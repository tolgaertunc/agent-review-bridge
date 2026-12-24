// End-to-end test of links and hooks against a throwaway data dir: the broker
// runs in this process, src/hook.mjs runs as a real subprocess with hook JSON
// on stdin, Codex delivery is faked (AGENT_REVIEW_BRIDGE_FAKE_CODEX).
// Tests 0 to 31; shared set-up and helpers in link-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { linkKit } from "./link-kit.mjs";
import { brokerScript, gitFor, spawnHook, stateOf } from "./testkit.mjs";

const { port, dir, sleep, sameTo, events, state, until, runHook, done, CLAUDE, GPT, CLAUDE2 } = linkKit(import.meta.filename);

// runs a hook (what runIt does) and waits for that hook's own request to be
// applied, not for the outbox to shrink (files left from an earlier step would
// end the wait too early)
const outbox = () => new Set(fs.readdirSync(path.join(dir, "outbox")));
async function applied(runIt) {
  const before = outbox();
  await runIt();
  const mine = [...outbox()].filter((f) => !before.has(f));
  await until(() => {
    const now = outbox();
    return mine.every((f) => !now.has(f));
  });
}

// 0. a stale owner (older protocol, e.g. a helper left over from before an
// update) steps down when a newer client calls, and the client takes over.
// It runs the version before this one, as after a real update.
const stale = spawn(process.execPath, brokerScript(`await b.call("status");console.log("owner");setInterval(()=>{},1000);`), {
  env: { ...process.env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "20" },
});
await new Promise((r) => stale.stdout.once("data", r));
const { call, inlineText, nextStep } = await import("../src/broker.mjs");
await call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" }); // op the stale owner wouldn't run new code for
await call("link_close", { endpoint: { app: "claude", id: "probe" } });
stale.kill();
assert.ok(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").includes('"op":"broker-step-down"'));
console.log("0 stale broker owner stepped down, newer client took over");

// 1. unlinked chats: hooks exit at once, nothing queued
let r = await runHook("claude", "stop", { session_id: CLAUDE.id, last_assistant_message: "hi" });
assert.equal(r.code, 0);
assert.equal(r.out, "");
r = await runHook("claude", "listen", { session_id: CLAUDE.id });
assert.equal(r.code, 0);
assert.equal(fs.readdirSync(path.join(dir, "outbox")).length, 0);
console.log(`1 unlinked: stop/listen exit 0 at once (${r.ms} ms)`);

// 2. auto mode reviewing every turn (in full in 38 and 39): a question goes
// only with its own turn, never with a later one; a delivery the bridge made
// is the bridge's once, through the hook too, so the same text pasted again
// is the user's; a user typing a look-alike of the bridge's header is still
// the user
{
  const P = { app: "openai", id: "gpt-question" };
  const R = { app: "claude", id: "claude-question-reviewer" };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-question-"));
  await call("auto_set", { endpoint: P, on: true, everyTurn: true, reviewer: R });
  const reviewOf = (last) => until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && m.text.includes(`Agent's final message:\n${last}`)), 15000);
  const asked = (m) => m.text.split("Agent's final message")[0];
  await runHook("openai", "prompt", { session_id: P.id, cwd: work, turn_id: "t11", prompt: "Old question." });
  await runHook("openai", "stop", { session_id: P.id, cwd: work, turn_id: "t12", last_assistant_message: "Answer to t12." });
  const t12 = await reviewOf("Answer to t12.");
  assert.match(asked(t12), /User's message:\n\(None: the app or a bridge message started this turn, not the user\.\)/, "another turn's question isn't this one's");
  assert.doesNotMatch(asked(t12), /Old question/);
  // (one review out to the reviewer at a time: t13's goes once t12's is answered)
  await call("advise", { endpoint: R, requestId: t12.id, decision: "approved" });
  await runHook("openai", "stop", { session_id: P.id, cwd: work, turn_id: "t13", last_assistant_message: "Answer to t13." });
  const t13 = await reviewOf("Answer to t13.");
  assert.doesNotMatch(asked(t13), /Old question/, "nor a later one's");
  const gen = () => state().auto[`openai:${P.id}`].generation;
  const promptHook = (turn_id, text) => applied(() => runHook("openai", "prompt", { session_id: P.id, cwd: work, turn_id, prompt: text }));
  const fix = await call("advise", { endpoint: R, requestId: t13.id, decision: "changes_requested", blocking: [{ title: "Handle errors." }] });
  const delivered = inlineText(await until(() => state().messages.find((m) => m.id === fix.id && m.dispatch)));
  const g1 = gen();
  await promptHook("b1", delivered);
  assert.equal(gen(), g1, "the delivery running as a prompt isn't the user's");
  await promptHook("u6", delivered);
  assert.equal(gen(), g1 + 1, "the same text pasted again later is the user's");
  const g = gen();
  await call("turn_start", { endpoint: P, turnId: "t14", prompt: "CODEX: Message m99999 (link L99999) please go on" });
  assert.equal(gen(), g + 1, "a look-alike header typed by the user is the user's");
  await call("auto_set", { endpoint: P, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("2 every turn: a question goes only with its own turn; a delivery is the bridge's once, through the hook too, so a later paste of it is the user's; a look-alike header is the user's");
}

// 7. one listener per session: a newer one supersedes the older (CLAUDE2
// reviews for GPT, its review open)
await call("link_create", { primary: GPT, advisor: CLAUDE2, request: "Review the migration." });
await call("receive", { side: "claude", endpoint: CLAUDE2 });
const older = runHook("claude", "listen", { session_id: CLAUDE2.id });
await sleep(800);
const newer = runHook("claude", "listen", { session_id: CLAUDE2.id }, { killAfter: 3000 });
r = await older;
assert.equal(r.code, 0, "older listener must step aside quietly");
await newer;
console.log("7 newer listener superseded the older one (exit 0, no wake)");

// 8. unlink: listener and hooks go quiet
await call("link_close", { endpoint: GPT });
r = await runHook("claude", "listen", { session_id: CLAUDE2.id });
assert.equal(r.code, 0);
console.log(`8 after unlink the listener exits at once (${r.ms} ms)`);

// 10. a one-off review answer still wakes the requester, although its link
// closes as the answer is posted
{
  const REQ = { app: "claude", id: "claude-requester" };
  const REV = { app: "claude", id: "claude-reviewer" };
  const rl = await call("link_create", { primary: REQ, advisor: REV, request: "Check the parser." });
  const requester = runHook("claude", "listen", { session_id: REQ.id });
  await sleep(1200);
  const got = await call("receive", { side: "claude", endpoint: REV });
  assert.match(got.messages[0].text, /Check the parser/);
  await call("advise", { endpoint: REV, requestId: got.messages[0].id, decision: "approved" });
  r = await requester;
  assert.equal(r.code, 2);
  assert.match(r.err, /The review you asked for/);
  assert.equal(state().links[rl.id].active, false);
  console.log("10 one-off review: answer woke the requester, link closed (also when simply approved)");
}

// 12. no message cap; old state is pruned
{
  const P = { app: "claude", id: "claude-bulk" };
  const A = { app: "claude", id: "claude-bulk-reviewer" };
  for (let i = 0; i < 250; i++) await call("link_create", { primary: P, advisor: A, request: `review ${i}` });
  assert.ok(state().messages.filter((m) => sameTo(m.toEndpoint, A)).length >= 250, "250 review requests, no cap");
  // age everything: read a day+ ago, or older than a week
  const s = state();
  for (const m of s.messages) m.ts = Date.now() - 8 * 24 * 3600_000;
  fs.writeFileSync(path.join(dir, "state.json.aged"), JSON.stringify(s));
  console.log(`12 250 review requests accepted (no cap); pruning checked below`);
}

// 16. one chat reviewing for two links at once: the answer goes to the
// request it names, and without a name it's refused instead of guessed
{
  const RV = { app: "claude", id: "claude-busy-reviewer" };
  const A = { app: "claude", id: "claude-requester-a" };
  const B = { app: "claude", id: "claude-requester-b" };
  const la = await call("link_create", { primary: A, advisor: RV, request: "Review A." });
  const lb = await call("link_create", { primary: B, advisor: RV, request: "Review B." });
  const msgs = (await call("receive", { side: "claude", endpoint: RV })).messages;
  const reqA = msgs.find((m) => /Review A/.test(m.text)).id;
  const reqB = msgs.find((m) => /Review B/.test(m.text)).id;
  await assert.rejects(call("advise", { endpoint: RV, decision: "approved" }), /request_id is required/);
  await call("advise", { endpoint: RV, requestId: reqA, decision: "approved", nits: [{ title: "A is fine." }] });
  const st = state();
  assert.equal(st.links[la.id].active, false, "A's review closed");
  assert.equal(st.links[lb.id].active, true, "B's review still open");
  assert.ok(st.messages.some((m) => m.kind === "review-result" && sameTo(m.toEndpoint, A) && /A is fine/.test(m.text)));
  assert.ok(!st.messages.some((m) => m.kind === "review-result" && sameTo(m.toEndpoint, B)));
  await call("advise", { endpoint: RV, requestId: reqB, decision: "approved" });
  assert.equal(state().links[lb.id].active, false);
  console.log("16 concurrent reviews: answer routed by request id, which is required");
}

// 17. pruning never drops unread messages by count
{
  const P = { app: "claude", id: "claude-flood" };
  const A = { app: "claude", id: "claude-flood-reviewer" };
  for (let i = 0; i < 600; i++) await call("link_create", { primary: P, advisor: A, request: `review ${i}` });
  const unread = state().messages.filter((m) => sameTo(m.toEndpoint, A) && !m.readAt).length;
  assert.equal(unread, 600, `all 600 unread review requests kept (got ${unread})`);
  console.log("17 600 unread messages kept; only read ones are capped");
}

// 14. owner dies while idle: a surviving server's keepOwner ping takes over and
// ingests the hook's request (this process stops owning by exiting the child
// test below, so run it on a fresh port + dir)
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-owner-"));
  const env2 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir2, AGENT_REVIEW_BRIDGE_PORT: port(1) };
  const proc = (body) => spawn(process.execPath, brokerScript(body), { env: env2 });
  const ownerA = proc(`await b.call("auto_set",{endpoint:{app:"claude",id:"S9"},on:true,everyTurn:true,reviewer:{app:"claude",id:"A9"}});console.log("ready");setInterval(()=>{},1000);`);
  await new Promise((r) => ownerA.stdout.once("data", r));
  const serverB = proc(`await b.call("ping");b.keepOwner(500);console.log("ready");setInterval(()=>{},1000);`);
  await new Promise((r) => serverB.stdout.once("data", r));
  ownerA.kill();
  await sleep(300);
  const t0 = Date.now();
  await spawnHook("claude", "stop", { session_id: "S9", last_assistant_message: "x" }, { env: env2 });
  const ev = () => fs.readFileSync(path.join(dir2, "events.jsonl"), "utf8");
  const end = Date.now() + 4000;
  while (!ev().includes('"op":"turn_queued"') && Date.now() < end) await sleep(50);
  serverB.kill();
  assert.ok(ev().includes('"op":"turn_queued"'), "surviving server must take over and ingest");
  console.log(`14 owner died while idle: surviving server took over, request ingested in ${Date.now() - t0} ms`);
}

// 15. a failed ChatGPT delivery (a review's answer) reaches the chat on the
// other end with its next prompt, and an owner loading week-old state prunes
// it (fresh broker so the failing fake applies)
{
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-fail-"));
  fs.copyFileSync(path.join(dir, "state.json.aged"), path.join(dir3, "state.json"));
  const env3 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir3, AGENT_REVIEW_BRIDGE_PORT: port(2), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "fail" };
  const P = { app: "claude", id: "claude-fail" };
  const owner = spawn(process.execPath, brokerScript(
    `const P=${JSON.stringify(P)};await b.call("link_create",{primary:{app:"openai",id:"gpt-gone"},advisor:P,request:"x"});` +
    `const id=(await b.call("receive",{side:"claude",endpoint:P})).messages[0].id;await b.call("advise",{endpoint:P,requestId:id,decision:"approved"});console.log("ready");setInterval(()=>{},1000);`), { env: env3 });
  await new Promise((r) => owner.stdout.once("data", r));
  const st3 = () => stateOf(dir3);
  // a review request still waiting for its answer on an open link is kept,
  // whatever its age (the reviews of a chat's turns wait for it)
  const s3 = st3();
  const waiting = (m) => m.kind === "review-request" && !m.answeredAt && s3.links[m.linkId]?.active;
  const left = s3.messages.filter((m) => !waiting(m));
  assert.ok(left.length < 10, `week-old messages pruned (left ${left.length})`);
  assert.ok(s3.messages.some(waiting), "week-old review requests still waiting on open links are kept");
  const run3 = async (event, input) => (await spawnHook("claude", event, { session_id: P.id, cwd: ".", ...input }, { env: env3 })).out;
  const end = Date.now() + 4000;
  while (!st3().notes.some((n) => n.kind === "bridge" && sameTo(n.to, P)) && Date.now() < end) await sleep(50);
  const out = await run3("prompt", { prompt: "next" });
  owner.kill();
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Couldn't hand review-result .* ChatGPT Desktop not reachable/);
  console.log("15 failed delivery shown to the chat on the other end with its next prompt; week-old state pruned on load");
}

// 18. a review request handed to a ChatGPT thread counts as read, but stays
// answerable until answered: not pruned after a day, nor by the read cap
{
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-open-"));
  const P = { app: "claude", id: "claude-slow" };
  const G = { app: "openai", id: "gpt-slow" };
  const old = Date.now() - 2 * 24 * 3600_000;
  const msg = (id, extra) => ({ id, from: "claude", to: "openai", toEndpoint: G, linkId: "L1", text: "x", ts: Date.now(), readAt: Date.now(), dispatch: { state: "sent", at: Date.now() }, ...extra });
  const seeded = {
    seq: 700, linkSeq: 1, notes: [],
    links: { L1: { id: "L1", mode: "review", active: true, createdAt: old, primary: P, advisor: G, advisories: [], round: 1 } },
    messages: [msg("m1", { kind: "review-request", ts: old, readAt: old }), ...Array.from({ length: 600 }, (_, i) => msg(`m${i + 2}`, { kind: "message" }))],
  };
  try {
    fs.writeFileSync(path.join(dir4, "state.json"), JSON.stringify(seeded));
    const env4 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir4, AGENT_REVIEW_BRIDGE_PORT: port(3) };
    const out = await new Promise((resolve) => {
      const p = spawn(process.execPath, brokerScript(
        `await b.call("status");` +
        `try{console.log(JSON.stringify(await b.call("advise",{endpoint:${JSON.stringify(G)},requestId:"m1",decision:"changes_requested",blocking:[{title:"still answerable"}]})))}catch(e){console.log(JSON.stringify({error:e.message}))}process.exit(0);`), { env: env4 });
      let o = "";
      p.stdout.on("data", (d) => (o += d));
      p.on("close", () => resolve(o));
    });
    const res = JSON.parse(out);
    assert.equal(res.error, undefined, res.error);
    assert.equal(res.delivered, "now");
    const kept = stateOf(dir4).messages.filter((m) => m.kind === "message").length;
    assert.ok(kept <= 500, `read messages still capped (kept ${kept})`);
    console.log("18 a day-old review request already handed to ChatGPT is still answerable; read messages still capped");
  } finally {
    fs.rmSync(dir4, { recursive: true, force: true });
  }
}

// 19. answers: one format, contradictions refused
{
  const RQ = { app: "claude", id: "claude-format" };
  const RV = { app: "claude", id: "claude-format-reviewer" };
  const l = await call("link_create", { primary: RQ, advisor: RV, request: "Check." });
  const id = state().messages.find((m) => m.linkId === l.id).id;
  await assert.rejects(call("advise", { endpoint: RV, requestId: id, decision: "approved", blocking: [{ title: "x" }] }), /an approval can't have must-fix items/);
  await assert.rejects(call("advise", { endpoint: RV, requestId: id, decision: "changes_requested", nits: [{ title: "x" }] }), /needs at least one must-fix item/);
  await assert.rejects(call("advise", { endpoint: RV, requestId: id, decision: "changes_requested", shouldFix: [{ title: "x" }] }), /if only should_fix items or nits are left, approve/);
  await assert.rejects(call("advise", { endpoint: RV, requestId: id, decision: "approved", blocking: [{ title: "x" }] }), /put real problems not worth another round in should_fix/);
  const a = await call("advise", { endpoint: RV, requestId: id, decision: "changes_requested", note: "Close.", blocking: [{ title: "Off by one", file: "a.js", line: 3, detail: "loop ends early" }], nits: [{ title: "Rename i" }] });
  assert.equal(a.text, "[CHANGES REQUESTED]\n\nClose.\n\nMust fix:\n- Off by one (a.js:3): loop ends early\n\nNits (optional, don't block approval):\n- Rename i");
  const l2 = await call("link_create", { primary: RQ, advisor: RV, request: "Again." });
  const id2 = state().messages.find((m) => m.linkId === l2.id).id;
  const b = await call("advise", { endpoint: RV, requestId: id2, decision: "approved", shouldFix: [{ title: "Empty input", file: "a.js", line: 7 }], nits: [{ title: "Rename i" }] });
  assert.equal(b.text, "[APPROVED]\n\nShould fix (in this change, or say why not; doesn't block approval):\n- Empty input (a.js:7)\n\nNits (optional, don't block approval):\n- Rename i");
  console.log("19 answers start with [APPROVED]/[CHANGES REQUESTED], should_fix and nits apart; contradictions refused");
}

// 20. review rounds: the next round goes to the same reviewer with the same
// kind; one continuation per round; none after approval, for someone else's
// review, or past the cap
{
  process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = "3";
  const RQ = { app: "claude", id: "claude-rounds" };
  const RV = { app: "openai", id: "gpt-rounds" };
  const answer = async (linkId, decision) => {
    const id = state().messages.find((m) => m.kind === "review-request" && m.linkId === linkId).id;
    return call("advise", { endpoint: RV, requestId: id, decision, ...(decision === "changes_requested" && { blocking: [{ title: "fix it" }] }) });
  };
  const l1 = await call("link_create", { primary: RQ, advisor: RV, request: "Plan: do it", plan: true });
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: l1.id, request: "early" }), /still waiting for its answer/);
  await answer(l1.id, "changes_requested");
  const res1 = state().messages.find((m) => m.kind === "review-result" && m.linkId === l1.id);
  assert.match(inlineText(res1), new RegExp(`bridge_review\\(round_of="${l1.id}"\\)`));
  await assert.rejects(call("link_continue", { primary: { app: "claude", id: "someone-else" }, roundOf: l1.id, request: "x" }), /not a review this chat asked for/);
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: l1.id, request: "x", plan: false }), /was a plan review/);
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: l1.id, request: "x", threadId: "gpt-other" }), /reviewed in another chat/);
  const l2 = await call("link_continue", { primary: RQ, roundOf: l1.id, request: "Changed X; I disagree on Y because Z." });
  assert.equal(l2.round, 2);
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: l1.id, request: "again" }), /already continued by/);
  const req2 = state().messages.find((m) => m.kind === "review-request" && m.linkId === l2.id);
  assert.deepEqual(req2.toEndpoint, RV);
  assert.ok(req2.plan, "a plan review stays a plan review");
  assert.match(req2.text, new RegExp(`^Round 2 of review ${l1.id}`));
  await answer(l2.id, "changes_requested");
  const l3 = await call("link_continue", { primary: RQ, roundOf: l2.id, request: "Round 3." });
  await answer(l3.id, "changes_requested");
  const res3 = state().messages.find((m) => m.kind === "review-result" && m.linkId === l3.id);
  assert.match(nextStep(res3), /last round allowed: stop and ask the user/);
  assert.match(nextStep(res3), /wait for the user's explicit approval/, "the plan gate stays");
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: l3.id, request: "Round 4." }), /3 rounds without approval: stop and ask the user/);
  const k1 = await call("link_create", { primary: RQ, advisor: RV, request: "Code." });
  await answer(k1.id, "approved");
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: k1.id, request: "more" }), /was approved; there is nothing to re-review/);
  delete process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS;
  console.log("20 review rounds: same reviewer and kind, round header, one continuation per round, refused after approval, for others, past the cap");
}

// 22. telling the bridge's prompts from the user's: exact text, once per
// delivery, so the same text again is the user's; a delivery still being sent
// already counts, and "sending" is on disk before the thread can run it. Hook
// events are applied once, even when an owner that died before removing one
// leaves it for the next owner.
{
  const P = { app: "openai", id: "gpt-detect" };
  const A = { app: "claude", id: "claude-detect-reviewer" };
  await call("auto_set", { endpoint: P, on: true, everyTurn: true, reviewer: A });
  const gen = () => state().auto[`openai:${P.id}`].generation;
  const g0 = gen();
  // a prompt and a Stop without turn ids (as Claude's are), each left in the
  // outbox twice under the same name: applied once
  const replay = async (name, op, args) => {
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(path.join(dir, "outbox", name), JSON.stringify({ op, args }));
      await until(() => !fs.existsSync(path.join(dir, "outbox", name)));
    }
  };
  await replay("0000000000001-1-aaaaaa.json", "turn_start", { endpoint: P, prompt: "Start." });
  assert.equal(gen(), g0 + 1, "a user prompt's event applied twice counts once");
  await replay("0000000000002-1-bbbbbb.json", "turn_end", { endpoint: P, lastMessage: "done" });
  const reqs = () => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, A));
  const req = await until(() => reqs()[0], 15000);
  await sleep(300);
  assert.equal(reqs().length, 1, "a replayed Stop is one review, not two");
  assert.ok(!state().auto[`openai:${P.id}`].jobs?.length, "and nothing left to send");
  assert.ok(events().some((e) => e.op === "outbox-replay-skipped" && e.file === "0000000000002-1-bbbbbb.json"));
  process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX = "slow";
  const adv = await call("advise", { endpoint: A, requestId: req.id, decision: "changes_requested", blocking: [{ title: "no" }] });
  const msg = () => state().messages.find((m) => m.id === adv.id);
  assert.equal(msg().dispatch.state, "sending", "sending is saved before the delivery is handed over");
  const delivered = inlineText(msg());
  assert.ok((await call("turn_start", { endpoint: P, turnId: "b1", prompt: delivered })).fromBridge, "a delivery still being sent already counts as the bridge's");
  assert.equal(gen(), g0 + 1);
  assert.ok(!(await call("turn_start", { endpoint: P, turnId: "u2", prompt: delivered })).fromBridge, "the same text in a later turn is the user's");
  assert.equal(gen(), g0 + 2);
  assert.ok(!(await call("turn_start", { endpoint: P, turnId: "u3", prompt: delivered.split("\n")[0] })).fromBridge, "a header alone is the user's");
  await until(() => msg().dispatch.state === "sent");
  process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX = "1";
  await call("auto_set", { endpoint: P, on: false });
  for (const bad of ["oops", "Infinity", "0", "-3", "2.5"]) {
    process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = bad;
    const RQ = { app: "claude", id: `claude-cap-${bad}` };
    const prev = await call("link_create", { primary: RQ, advisor: A, request: "x" });
    const id = state().messages.find((m) => m.linkId === prev.id).id;
    await call("advise", { endpoint: A, requestId: id, decision: "changes_requested", blocking: [{ title: "x" }] });
    assert.equal((await call("link_continue", { primary: RQ, roundOf: prev.id, request: "y" })).round, 2, `cap "${bad}" falls back to 6`);
  }
  delete process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS;
  console.log("22 bridge prompts: exact text, once per delivery, counted while still sending; hook events applied once; a bad cap falls back to 6");
}

// 23. an owner that takes over doesn't resend a delivery whose turn already
// ran: it was stuck in "sending", but its prompt was matched
{
  const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-resend-"));
  try {
    const P = { app: "openai", id: "gpt-resend" };
    const old = Date.now() - 5 * 60_000;
    const m = (id, extra) => ({ id, from: "claude", to: "openai", toEndpoint: P, kind: "review-result", linkId: "L1", text: "x", ts: old, readAt: null, ...extra });
    fs.writeFileSync(
      path.join(dir5, "state.json"),
      JSON.stringify({
        seq: 3, linkSeq: 1, notes: [],
        links: { L1: { id: "L1", mode: "review", active: false, createdAt: old, closedAt: old, primary: P, advisor: { app: "claude", id: "c" }, advisories: [], round: 1, decision: "approved" } },
        // (an older version's records: none says when its queueing began; m3
        // may have been queued, so with no trace of it in the thread it isn't
        // sent again on a guess)
        messages: [m("m1", { dispatch: { state: "sending", at: old }, promptMatched: old }), m("m2", { dispatch: { state: "sending", at: old } }), m("m3", { dispatch: { state: "sending", at: Date.now() - 10_000, clientId: "cid-legacy" } })],
      }),
    );
    const env5 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir5, AGENT_REVIEW_BRIDGE_PORT: port(4), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.01" };
    await new Promise((resolve) => {
      const p = spawn(process.execPath, brokerScript(`await b.call("status");setTimeout(()=>process.exit(0),1000);`), { env: env5 });
      p.on("close", resolve);
    });
    const st5 = stateOf(dir5);
    const ev5 = fs.readFileSync(path.join(dir5, "events.jsonl"), "utf8");
    assert.equal(st5.messages.find((x) => x.id === "m1").dispatch.state, "sent");
    assert.ok(!/"op":"fake-codex-deliver"[^\n]*"text":"CLAUDE: The review you asked for: m1 /.test(ev5), "a matched delivery isn't sent again");
    assert.match(ev5, /"op":"fake-codex-deliver"[^\n]*m2 \(link L1\)/, "an unmatched stuck one is retried");
    assert.ok(!ev5.includes("cid-legacy") || !/"op":"fake-codex-deliver"[^\n]*cid-legacy/.test(ev5), "an older version's send with an id isn't sent again");
    assert.equal(st5.messages.find((x) => x.id === "m3").dispatch.state, "unconfirmed");
    console.log("23 a stuck delivery whose turn already ran isn't resent; an unmatched one is retried");
  } finally {
    fs.rmSync(dir5, { recursive: true, force: true });
  }
}

// 24. the user's rules file reaches every chat working through the bridge
// (linked, or answered after its review link closed) through the prompt hook,
// never inside a peer message, and nothing reaches an unrelated chat
{
  const rules = path.join(process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md");
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, "Always answer in Turkish.\n");
  const ctx = async (endpoint) => {
    const o = (await runHook(endpoint.app, "prompt", { session_id: endpoint.id, prompt: "hello" })).out;
    return o ? JSON.parse(o).hookSpecificOutput.additionalContext : "";
  };
  assert.equal(await ctx({ app: "openai", id: "gpt-unrelated" }), "", "an unrelated chat gets nothing");
  const P = { app: "openai", id: "gpt-rules" };
  const open = await call("link_create", { primary: P, advisor: { app: "claude", id: "claude-rules" }, request: "Open while the rules are checked." });
  assert.match(await ctx(P), /Your user's own standing rules for work through agent-review-bridge \(from .*rules\.md\)[\s\S]*Always answer in Turkish\./);
  const RQ = { app: "openai", id: "gpt-rules-requester" };
  const RV = { app: "claude", id: "claude-rules-reviewer" };
  const rl = await call("link_create", { primary: RQ, advisor: RV, request: "Check." });
  await call("advise", { endpoint: RV, requestId: state().messages.find((m) => m.linkId === rl.id).id, decision: "approved" });
  assert.equal(state().links[rl.id].active, false);
  assert.match(await ctx(RQ), /Always answer in Turkish/, "the answer to a closed review still comes with the rules");
  const delivered = await until(() => events().find((e) => e.op === "fake-codex-deliver" && e.threadId === RQ.id));
  assert.doesNotMatch(delivered.text, /Always answer in Turkish/, "rules never travel inside a peer message");
  // an answer written two days ago but handed over just now still counts
  {
    const dir6 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-late-"));
    try {
      const old = Date.now() - 2 * 24 * 3600_000;
      const late = { id: "m1", from: "claude", to: "openai", toEndpoint: RQ, kind: "review-result", linkId: "L1", text: "x", ts: old, readAt: Date.now(), dispatch: { state: "sent", at: Date.now() } };
      fs.writeFileSync(path.join(dir6, "state.json"), JSON.stringify({ seq: 1, linkSeq: 1, notes: [], links: { L1: { id: "L1", mode: "review", active: false, primary: RQ, advisor: RV, createdAt: old, closedAt: old } }, messages: [late] }));
      const { out } = await spawnHook("openai", "prompt", { session_id: RQ.id, prompt: "x", cwd: "." }, { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir6 } });
      assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /Always answer in Turkish/, "counted from when it was handed over, not written");
    } finally {
      fs.rmSync(dir6, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(rules, "x".repeat(9000));
  assert.match(await ctx(P), /\(Cut at 8000 characters; the file is longer\.\)/);
  fs.writeFileSync(rules, "  \n");
  assert.doesNotMatch(await ctx(P), /standing rules/, "an empty file adds nothing");
  fs.rmSync(rules);
  await call("link_close", { linkId: open.id });
  console.log("24 rules file: to linked chats and to answered closed reviews, never in peer messages, capped; unrelated chats get nothing");
}

// 25. only a Claude Desktop session id is kept for opening a session, and only
// one Desktop's own record ties to that session: the id a server sees is
// inherited by whatever a Desktop session starts
{
  const org = path.join(process.env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR, "account", "org");
  fs.mkdirSync(org, { recursive: true });
  const record = (hostId, rec) => fs.writeFileSync(path.join(org, `${hostId}.json`), JSON.stringify({ recordKind: "ccd", sessionId: hostId, ...rec }));
  const reach = async (id) => (await call("reach", { endpoint: { app: "claude", id } })).hostId;
  const kept = () => state().hosts ?? {};
  await assert.rejects(call("host", { endpoint: { app: "claude", id: "c" }, hostId: "last" }), /not a Claude Desktop session id/);
  await assert.rejects(call("host", { endpoint: { app: "openai", id: "g" }, hostId: "local_x" }), /not a Claude Desktop session id/);
  // the Desktop session itself
  record("local_c-1", { cliSessionId: "c" });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "c" }, hostId: "local_c-1" }), { ok: true });
  assert.equal(await reach("c"), "local_c-1");
  // a CLI started from that session's shell, or Desktop's own binary run by
  // hand for another session: same inherited id, another session
  // (refused: the record is another session's; nothing to keep, so
  // state.json isn't written)
  const seq = state().saveSeq;
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "cli-from-shell" }, hostId: "local_c-1" }), { ok: false });
  assert.equal(state().saveSeq, seq, "a report that changes nothing isn't saved");
  assert.equal(await reach("cli-from-shell"), null);
  // reported again by the session that has it: nothing new, nothing saved
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "c" }, hostId: "local_c-1" }), { ok: true });
  assert.equal(state().saveSeq, seq);
  // a session that moved into a worktree keeps its id there; a record naming
  // two different sessions confirms neither
  record("local_w-1", { cliSessionId: "w", enteredWorktree: { path: "x", cliSessionId: "w" } });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "w" }, hostId: "local_w-1" }), { ok: true });
  record("local_two-1", { cliSessionId: "before", enteredWorktree: { path: "x", cliSessionId: "after" } });
  for (const id of ["before", "after"]) assert.deepEqual(await call("host", { endpoint: { app: "claude", id }, hostId: "local_two-1" }), { ok: false }, `ambiguous record: ${id}`);
  // an inherited id reported for a session whose own kept id still holds
  // (the same session resumed from a shell another Desktop session started)
  // is refused, and the kept one stays
  record("local_other-1", { cliSessionId: "someone" });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "c" }, hostId: "local_other-1" }), { ok: false });
  assert.equal(await reach("c"), "local_c-1");
  // no record (not written yet as the session starts, Desktop not installed,
  // or a made-up id): nothing kept, and it can be reported again
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "n" }, hostId: "local_none-1" }), { ok: false });
  record("local_none-1", { cliSessionId: "n" });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "n" }, hostId: "local_none-1" }), { ok: true }, "kept once the record is there");
  // a record Desktop hasn't finished writing (no session named yet) refuses
  // it for now; the completed record then keeps it
  record("local_partial-1", {});
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "partial" }, hostId: "local_partial-1" }), { ok: false });
  assert.equal(kept().partial, undefined);
  record("local_partial-1", { cliSessionId: "partial" });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "partial" }, hostId: "local_partial-1" }), { ok: true }, "kept once the record is complete");
  assert.equal(await reach("partial"), "local_partial-1");
  assert.equal(kept()["cli-from-shell"], undefined, "an unverified id is never kept");
  // a kept id is checked again each time it would be used (ids kept by an
  // older version, before this check, included): one whose record no longer
  // ties it to the session, or is gone, isn't used
  record("local_w-1", { cliSessionId: "someone-else" });
  assert.equal(await reach("w"), null, "a kept id Desktop's record no longer ties to the session isn't used");
  fs.rmSync(path.join(org, "local_c-1.json"));
  assert.equal(await reach("c"), null, "a kept id whose record is gone isn't used");
  // and a kept id that a later report can't confirm is dropped
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "c" }, hostId: "local_c-1" }), { ok: false });
  assert.equal(kept().c, undefined);
  // the session then opened again in Desktop under a new id: that one is kept
  record("local_c-2", { cliSessionId: "c" });
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "c" }, hostId: "local_c-2" }), { ok: true });
  assert.equal(kept().c, "local_c-2");
  assert.equal(await reach("c"), "local_c-2");
  // records that aren't one of that id (unreadable, not an object, another
  // id inside) are no record of it; one in a later org folder still counts
  fs.writeFileSync(path.join(org, "local_odd-1.json"), "null");
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "odd" }, hostId: "local_odd-1" }), { ok: false });
  fs.writeFileSync(path.join(org, "local_odd-1.json"), JSON.stringify({ sessionId: "local_elsewhere-1", cliSessionId: "odd" }));
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "odd" }, hostId: "local_odd-1" }), { ok: false }, "a record with another id inside isn't this one's");
  const org2 = path.join(process.env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR, "account", "org2");
  fs.mkdirSync(org2, { recursive: true });
  fs.writeFileSync(path.join(org2, "local_odd-1.json"), JSON.stringify({ sessionId: "local_odd-1", cliSessionId: "odd" }));
  assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "odd" }, hostId: "local_odd-1" }), { ok: true }, "found in another org folder");
  fs.rmSync(org2, { recursive: true });
  // auto mode's own review of a turn, to a Claude reviewer that isn't open,
  // with the user's "always open": opened through Claude Desktop by the id
  // Desktop's record ties to it; one without such an id isn't opened
  {
    const cfgDir = process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ openClosedApps: "always" }));
    process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN = "1";
    const openedLog = path.join(dir, "fake-opened.log");
    const opened = () => (fs.existsSync(openedLog) ? fs.readFileSync(openedLog, "utf8").trim().split("\n") : []);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-open-"));
    record("local_opened-1", { cliSessionId: "claude-opened" });
    assert.deepEqual(await call("host", { endpoint: { app: "claude", id: "claude-opened" }, hostId: "local_opened-1" }), { ok: true });
    for (const [R, url] of [
      [{ app: "claude", id: "claude-opened" }, "claude://code/continue?session=local_opened-1"],
      [{ app: "claude", id: "claude-not-opened" }, null],
      // its kept id is Desktop's record of another session now
      [{ app: "claude", id: "w" }, null],
    ]) {
      const P = { app: "openai", id: `gpt-opens-${R.id}` };
      const before = opened().length;
      await call("auto_set", { endpoint: P, on: true, everyTurn: true, reviewer: R });
      await runHook("openai", "stop", { session_id: P.id, cwd: work, turn_id: `t-${R.id}`, last_assistant_message: "Done." });
      await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R)), 15000);
      assert.deepEqual(opened().slice(before), url ? [url] : [], R.id);
      await call("auto_set", { endpoint: P, on: false });
    }
    delete process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN;
    fs.rmSync(path.join(cfgDir, "config.json"));
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log("25 host ids: only Claude Desktop's local_… ids, only for Claude chats, only as Desktop's own record has them");
}

// 25b. where a chat was last seen calling from: kept per chat, shown with its
// links, replaced by the next report; nothing else is taken
{
  const P = { app: "claude", id: "seen-primary" };
  const link = await call("link_create", { primary: P, request: "seen" });
  const lastSeen = async () => (await call("status", { endpoint: P })).links.find((l) => l.id === link.id).lastSeen;
  assert.deepEqual(await lastSeen(), { primary: null });
  await call("seen", { endpoint: P, surface: "cli" });
  assert.equal((await lastSeen()).primary.surface, "cli");
  await call("seen", { endpoint: P, surface: "app" });
  assert.equal((await lastSeen()).primary.surface, "app", "the newest report wins");
  await assert.rejects(call("seen", { endpoint: P, surface: "desktop" }), /not a chat and surface/);
  await call("link_close", { linkId: link.id });
  console.log("25b last seen: per chat, shown with its links, the newest report wins, only app, cli or unknown");
}

// 26. bridge_send goes to the link that was checked before sending, even if a
// newer link appears in between; a link closed meanwhile is refused
{
  const S = { app: "claude", id: "claude-sender" };
  const a = await call("link_create", { primary: S, advisor: { app: "openai", id: "gpt-checked" }, request: "x" });
  const checked = await call("send_target", { endpoint: S });
  await call("link_create", { primary: S, advisor: { app: "openai", id: "gpt-newer" }, request: "x" });
  const sent = await call("send", { endpoint: S, text: "hi", linkId: checked.linkId });
  assert.deepEqual(sent.to, { app: "openai", id: "gpt-checked" });
  await call("link_close", { linkId: a.id });
  await assert.rejects(call("send", { endpoint: S, text: "hi", linkId: a.id }), /no longer open for this chat; try again/);
  console.log("26 bridge_send: to the checked link, not a newer one; refused if it closed meanwhile");
}

// 27. a bridge prompt that comes back slightly changed (CRLF line ends, a
// trailing newline) still counts as the bridge's, so the round cap holds; a
// header alone is still the user's
{
  const P = { app: "openai", id: "gpt-crlf" };
  const A = { app: "claude", id: "claude-crlf-reviewer" };
  await call("auto_set", { endpoint: P, on: true, everyTurn: true });
  const l = await call("link_create", { primary: P, advisor: A, request: "x" });
  const req = state().messages.find((m) => m.kind === "review-request" && m.linkId === l.id);
  const adv = await call("advise", { endpoint: A, requestId: req.id, decision: "changes_requested", blocking: [{ title: "no" }] });
  const delivered = inlineText(state().messages.find((m) => m.id === adv.id));
  assert.ok(!(await call("turn_start", { endpoint: P, turnId: "u2", prompt: delivered.split("\n")[0] })).fromBridge, "a header alone is the user's");
  assert.ok((await call("turn_start", { endpoint: P, turnId: "b1", prompt: delivered.replace(/\n/g, "\r\n") + "\r\n" })).fromBridge, "changed line ends: still the bridge's");
  await call("auto_set", { endpoint: P, on: false });
  console.log("27 a bridge prompt with changed line ends still counts as the bridge's; a header alone doesn't");
}

// 28. a long wake reaches the Claude session whole, down to its final
// instruction line, and only then counts as read
{
  const G = { app: "openai", id: "gpt-long" };
  const C = { app: "claude", id: "claude-long-reviewer" };
  const l = await call("link_create", { primary: G, advisor: C, request: `${"a".repeat(9_000)}\ndiff --git a/x b/x\n${"+line of the diff\n".repeat(1_100)}` });
  const req = state().messages.find((m) => m.kind === "review-request" && m.linkId === l.id);
  r = await runHook("claude", "listen", { session_id: C.id });
  assert.equal(r.code, 2);
  assert.ok(r.err.length > 25_000, `the whole wake arrived (${r.err.length} characters)`);
  assert.ok(r.err.trimEnd().endsWith(`answer once with bridge_advise (request_id ${req.id}).`), "down to its last line");
  await until(() => state().messages.find((m) => m.id === req.id).readAt);
  await call("link_close", { linkId: l.id });
  console.log(`28 a long wake (${r.err.length} characters) arrives whole, then counts as read`);
}

// 30. one turn, many prompt hooks: Claude Code runs UserPromptSubmit with the
// running turn's prompt_id for a message typed mid-turn and for its own
// background-task notice (measured). They keep the turn's task and baseline
// and don't start a generation; the user's message is added to the task.
// Only equal, present ids count as one turn.
{
  const { turnFile } = await import("../src/broker.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-mid-"));
  execFileSync("git", ["-C", work, "init", "-q"]);
  fs.writeFileSync(path.join(work, "c.js"), "1\n");
  const P = { app: "claude", id: "claude-mid-turn" };
  const G = { app: "openai", id: "gpt-mid-turn" };
  await call("auto_set", { endpoint: P, on: true, everyTurn: true, reviewer: G });
  const link = () => state().auto[`claude:${P.id}`];
  const prompt = (prompt_id, text) => applied(() => runHook("claude", "prompt", { session_id: P.id, cwd: work, prompt: text, ...(prompt_id && { prompt_id }) }));
  const base = () => JSON.parse(fs.readFileSync(turnFile(P), "utf8"));
  const review = async (prompt_id, answer) => {
    await runHook("claude", "stop", { session_id: P.id, cwd: work, last_assistant_message: answer, ...(prompt_id && { prompt_id }) });
    const m = await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G) && m.text.includes(`Agent's final message:\n${answer}`)), 15000);
    // answered, so the next turn's review can go (one is out at a time)
    await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
    return m.text;
  };
  const notice = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>";

  await prompt("t1", "Build the importer.");
  const g = link().generation;
  const b1 = base();
  assert.equal(b1.turnId, "t1");
  await prompt("t1", notice);
  await prompt("t1", "Be quick.");
  await prompt("t1", notice);
  assert.equal(link().generation, g, "mid-turn messages and notices start no generation");
  assert.deepEqual(base(), b1, "the turn's baseline is kept");
  let text = await review("t1", "Importer built.");
  assert.match(text, /User's message:\nBuild the importer\.\n\nAdded by the user while the turn was running:\nBe quick\.\n\nAgent's final message/);
  assert.ok(!text.includes("task-notification"), "the app's notices aren't the user's");

  // a turn the app's notice starts (idle session) isn't the user's either
  await prompt("t2", notice);
  assert.equal(link().generation, g, "a notice starts no generation");
  text = await review("t2", "Noted the task.");
  assert.match(text, /User's message:\n\(None: the app or a bridge message started this turn/);

  // an interrupted turn (no Stop) followed by a new task: the new id gets a
  // new baseline and only its own message
  await prompt("t3", "Task A.");
  const b3 = base();
  await prompt("t4", "Task B.");
  assert.equal(base().turnId, "t4");
  assert.ok(base().at >= b3.at);
  assert.equal(link().generation, g + 2);
  text = await review("t4", "Did B.");
  assert.match(text, /User's message:\nTask B\.\n\nAgent's final message/);

  // without ids every prompt is a new turn, as before
  await prompt(null, "First.");
  const b5 = base();
  await sleep(5);
  await prompt(null, "Second.");
  assert.notDeepEqual(base(), b5, "no id: new baseline");
  assert.equal(link().generation, g + 4);
  text = await review(null, "Did both.");
  assert.match(text, /User's message:\nSecond\.\n\nAgent's final message/);
  await call("auto_set", { endpoint: P, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("30 mid-turn: messages typed during a turn join its task, notices are ignored, the baseline holds; new or missing ids start a turn");
}

// 30a. a one-off `claude -p` waits for its background hooks: nothing listens
// in it, though an unattended session of any other kind does
{
  const P = { app: "claude", id: "claude-print-mode" };
  await call("auto_set", { endpoint: P, on: true });
  const listener = path.join(dir, "listeners", `claude-${P.id}.json`);
  for (const [flag, heard] of [["-p", false], ["--verbose", true]]) {
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", flag, "x"], { stdio: "ignore" });
    try {
      const env = { ...process.env, CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_PID: String(owner.pid) };
      const r = runHook("claude", "listen", { session_id: P.id }, { env, killAfter: 8000 });
      if (heard) {
        await until(() => fs.existsSync(listener), 7000);
        await call("auto_set", { endpoint: P, on: false });
      } else {
        assert.equal((await r).code, 0, "it ends by itself");
        assert.ok(!fs.existsSync(listener));
      }
      await r;
    } finally {
      owner.kill();
    }
  }
  console.log("30a nothing listens in a claude -p; in another unattended session it does");
}

// 30b. the turn auto mode was turned on in, whose start nobody saw: not sent
// when nothing changed since, whatever happens before a reviewer is there;
// sent when something did, not as "not the user's"
{
  const { fingerprint } = await import("../src/git.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-first-"));
  gitFor(work)("init", "-q");
  const write = (text) => fs.writeFileSync(path.join(work, "d.js"), text);
  for (const app of ["claude", "openai"]) {
    const G = { app: "openai", id: `gpt-first-turn-${app}` };
    const asked = () => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G));
    const [quiet, busy] = ["quiet", "busy"].map((x) => ({ app, id: `${app}-first-turn-${x}` }));
    const on = (endpoint) => call("auto_set", { endpoint, on: true, everyTurn: true, paths: [{ path: work, fp: fingerprint(work).hash, head: null }] });
    const stop = async (endpoint, answer) => {
      await runHook(app, "stop", { session_id: endpoint.id, cwd: work, last_assistant_message: answer });
      await until(() => state().auto[`${app}:${endpoint.id}`].jobs?.every((j) => j.ends), 15000);
    };
    write("1\n");
    for (const endpoint of [quiet, busy]) await on(endpoint);
    await stop(quiet, "It's on.");
    write("2\n"); // after its end
    await stop(busy, "Changed it.");
    write("1\n"); // taken back after its end
    for (const endpoint of [quiet, busy]) await call("auto_set", { endpoint, on: true, reviewer: G });
    const m = await until(() => asked()[0], 15000);
    assert.match(m.text, /User's message:\n\(Not known: this way of reviewing was turned on during this turn\.\)\n\nAgent's final message:\nChanged it\./);
    await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
    await until(() => !state().auto[`${app}:${quiet.id}`].jobs?.length);
    assert.equal(asked().length, 1, `${app}: the unchanged one isn't sent`);
    for (const endpoint of [quiet, busy]) await call("auto_set", { endpoint, on: false });
    // the Stop hook ran out of time for one of two paths: not taken as unchanged
    const [a, b] = ["a", "b"].map((x) => path.join(work, x));
    for (const [n, ends, sent] of [[1, { [a]: "A", [b]: "B" }, false], [2, { [a]: "A" }, true], [3, { [a]: "A", [b]: null }, true]]) {
      const P = { app, id: `${app}-first-turn-cut-${n}` };
      const R = { app: "openai", id: `gpt-first-turn-cut-${app}-${n}` };
      await call("auto_set", { endpoint: P, on: true, everyTurn: true, paths: [{ path: a, fp: "A" }, { path: b, fp: "B" }] });
      await call("turn_end", { endpoint: P, lastMessage: "Done.", cwd: work, scope: app === "claude" ? [a, b] : undefined, at: n, more: true });
      await call("turn_facts", { endpoint: P, at: n, ends });
      await call("auto_set", { endpoint: P, on: true, reviewer: R });
      await until(() => !state().auto[`${app}:${P.id}`].jobs?.length, 15000);
      assert.equal(state().messages.some((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R)), sent, `${app}: ${JSON.stringify(ends)}`);
      await call("auto_set", { endpoint: P, on: false });
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  console.log("30b the turn auto mode was turned on in, for either side: nothing sent without changes; with changes, its start is said to be unknown");
}

// 31. auto mode in the broker and the hooks: approvals cover the request's
// content; plan approvals don't approve code; the end-of-turn check stops
// unreviewed changes once, not while a review waits; the reminder counts
// the user's turns only; an own-initiative plan doesn't wait for the user
{
  const { fingerprint } = await import("../src/git.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-auto-"));
  try {
    const g = gitFor(work, { encoding: "utf8" });
    g("init", "-q");
    fs.writeFileSync(path.join(work, "a.js"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    const head = g("rev-parse", "HEAD").trim();
    const A = { app: "claude", id: "claude-auto-1" };
    const R = { app: "openai", id: "gpt-auto-1" };
    const fpNow = () => fingerprint(work).hash;
    await call("auto_set", { endpoint: A, on: true, paths: [{ path: work, fp: fpNow(), head }] });
    const stop = async (extra = {}) => {
      const r = await runHook("claude", "stop", { session_id: A.id, cwd: work, ...extra });
      return r.out ? JSON.parse(r.out) : null;
    };
    assert.equal(await stop(), null, "nothing changed: the turn ends");
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    const blocked = await stop();
    assert.equal(blocked.decision, "block");
    assert.match(blocked.reason, /hasn't approved the current changes in .*agent-review-bridge-auto-/);
    assert.equal(await stop({ stop_hook_active: true }), null, "stopping again over the same changes goes through");
    // a turn the bridge's own wake started (stop_hook_active set) is still checked
    fs.writeFileSync(path.join(work, "a.js"), "2b\n");
    assert.ok(await stop({ stop_hook_active: true }), "new changes stop a woken turn too");
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    await stop();
    // a review asked about this content: the check waits, then the approval covers it
    const fpAsked = fpNow();
    const l = await call("link_create", { primary: A, advisor: R, request: "check", reqPaths: [{ path: work, fp: fpAsked, head }] });
    assert.equal(await stop(), null, "a review is waiting: the turn may end");
    fs.writeFileSync(path.join(work, "a.js"), "3\n"); // changed while the review ran
    const reqId = state().messages.find((m) => m.linkId === l.id).id;
    await call("advise", { endpoint: R, requestId: reqId, decision: "approved" });
    assert.equal(state().auto[`claude:${A.id}`].paths[work].approved, fpAsked, "the approval covers what was asked about");
    assert.ok(await stop(), "content changed during the review stays unreviewed");
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    assert.equal(await stop(), null, "back to the approved content");
    // committing approved content isn't new work
    g("commit", "-qam", "two");
    assert.equal(await stop(), null, "a commit of the approved content keeps it approved");
    // a plan approval doesn't approve code
    fs.writeFileSync(path.join(work, "a.js"), "4\n");
    const pl = await call("link_create", { primary: A, advisor: R, request: "plan", plan: true, noGate: true, reqPaths: [{ path: work, fp: fpNow(), head }] });
    await call("advise", { endpoint: R, requestId: state().messages.find((m) => m.linkId === pl.id).id, decision: "approved" });
    assert.ok(await stop(), "a plan approval doesn't approve the code");
    const planResult = state().messages.find((m) => m.kind === "review-result" && m.linkId === pl.id);
    assert.match(nextStep(planResult), /by your own choice: once it's approved, go on/);
    assert.doesNotMatch(nextStep(planResult), /wait for the user's explicit approval/);
    // the prompt hook: the instruction always, the reminder after five user turns
    const ctx = async (prompt, turn) => {
      const r = await runHook("claude", "prompt", { session_id: A.id, cwd: work, prompt, prompt_id: turn });
      return r.out ? JSON.parse(r.out).hookSpecificOutput.additionalContext : "";
    };
    assert.match(await ctx("go", "u1"), /Auto mode is on/);
    await until(() => state().auto[`claude:${A.id}`].turns === 1);
    await ctx("<task-notification>\n<task-id>x</task-id>\n</task-notification>", "u1b");
    await ctx("faster", "u1");
    for (const t of ["u2", "u3", "u4", "u5"]) await ctx("more", t);
    await until(() => state().auto[`claude:${A.id}`].turns === 5);
    assert.match(await ctx("and more", "u6"), /you haven't consulted the reviewer for a few turns/);
    // the user's prompts don't make the same changes stop the turn again; new changes do
    fs.writeFileSync(path.join(work, "a.js"), "5\n");
    assert.equal((await stop())?.decision, "block", "new changes stop the turn");
    await ctx("next", "u7");
    assert.equal(await stop(), null, "the same changes after the user's prompt: not again");
    await ctx("and next", "u8");
    assert.equal(await stop(), null, "nor after a second one");
    fs.writeFileSync(path.join(work, "a.js"), "6\n");
    assert.equal((await stop())?.decision, "block", "changed content stops it again");
    // a file that can't be reached is said so, not taken as deleted
    fs.mkdirSync(path.join(work, "sub"));
    fs.writeFileSync(path.join(work, "sub", "f.js"), "f\n");
    g("add", ".");
    g("commit", "-qm", "sub");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.chmodSync(path.join(work, "sub"), 0);
      try {
        assert.match((await stop()).reason, /couldn't check .*agent-review-bridge-auto-.*can't read .*f\.js \(EACCES\)/);
      } finally {
        fs.chmodSync(path.join(work, "sub"), 0o755);
      }
    }
    await call("auto_set", { endpoint: A, on: false });
    assert.equal(await stop(), null, "off: no check");
    console.log("31 auto mode: approvals cover the request, plans don't approve code, the turn check and reminder behave, own-initiative plans go on");
  } finally {
    try {
      fs.chmodSync(path.join(work, "sub"), 0o755);
    } catch {
      // not made
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

done();
