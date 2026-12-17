// End-to-end test of links and hooks, continued from test-link-2.mjs.
// Tests 39 to 52; shared set-up and helpers in link-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { linkKit } from "./link-kit.mjs";
import { earlier } from "../src/request.mjs";

const { port, dir, sleep, sameTo, brokerUrl, hook, events, state, until, runHook, done, CLAUDE, GPT, CLAUDE2 } = linkKit(import.meta.filename);
const { call, inlineText, nextStep } = await import("../src/broker.mjs");
// this process owns the broker from the start, with a state.json (as the tests before this part left one)
await call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" });
await call("link_close", { endpoint: { app: "claude", id: "probe" } });
let r;

// 39. auto mode reviewing every turn, ChatGPT working with a Claude reviewer:
// turns wait until a Claude chat joins with auto mode's code, then go to it;
// the chat's own folder is used when none is tracked; the bridge's deliveries
// run as prompts and aren't the user's, so a fix turn is the next round; the
// Stop hook doesn't stop the turn; a Claude reviewer's failure or approval
// wait reaches the working chat as a note, not a wake
{
  const { execFileSync } = await import("node:child_process");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-every-gpt-"));
  try {
    const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
    g("init", "-q");
    fs.writeFileSync(path.join(work, "b.js"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    const W = { app: "openai", id: "gpt-every-39" };
    const R = { app: "claude", id: "claude-reviewer-39" };
    const key = `openai:${W.id}`;
    const entry = () => state().auto[key];
    await call("auto_set", { endpoint: W, on: true, everyTurn: true }); // no folder known yet
    let turn = 0;
    const prompt = (p) => runHook("openai", "prompt", { session_id: W.id, cwd: work, prompt: p, turn_id: `u${++turn}` });
    const stop = (last) => runHook("openai", "stop", { session_id: W.id, cwd: work, turn_id: `u${turn}`, last_assistant_message: last });
    const reviewOf = (n) => until(() => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && state().links[m.linkId]?.everyTurn && !state().links[m.linkId].request)[n], 15000);
    const notesFor = () => state().notes.filter((n) => sameTo(n.to, W) && !n.deliveredAt);
    // no reviewer yet: the turn waits, and the chat hears why with its next prompt
    await prompt("Make b.js print 2.");
    fs.writeFileSync(path.join(work, "b.js"), "2\n");
    assert.equal((await stop("b.js prints 2.")).out, "", "the Stop hook doesn't stop the turn");
    await until(() => notesFor().some((n) => /has no reviewer yet, so the reviews of your turns wait/.test(n.text)), 8000);
    assert.equal(entry().jobs.length, 1, "the turn waits for a reviewer");
    // a Claude chat joins with auto mode's code: it becomes the reviewer, and the turn goes to it
    const bind = await call("link_create", { primary: W, request: "Bind me.", autoReviewer: true, everyTurn: true });
    assert.equal((await call("link_join", { code: bind.joinCode, endpoint: R })).autoReviewer, true);
    const bindReq = state().messages.find((m) => m.linkId === bind.id && m.kind === "review-request");
    await call("receive", { side: "claude", endpoint: R });
    // whatever the reviewer answers to the request that only binds it
    await call("advise", { endpoint: R, requestId: bindReq.id, decision: "changes_requested", blocking: [{ title: "Nothing to bind?" }] });
    const r1 = await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && m.linkId !== bind.id), 15000);
    assert.match(r1.text, /^Automatic review of a turn of ChatGPT chat gpt-every-39 \(turn u1\)/);
    assert.match(r1.text, /User's message:\nMake b\.js print 2\./);
    assert.ok(work in entry().paths || fs.realpathSync(work) in entry().paths, "the chat's own folder is used and tracked");
    assert.equal(state().messages.filter((m) => sameTo(m.toEndpoint, W) && m.kind === "review-result").length, 0, "the binding review's answer wakes no one");
    assert.equal(entry().chain ?? null, null, "nor starts a fix loop");
    // changes requested: delivered to the ChatGPT chat as a prompt, which isn't
    // the user's, so the turn it starts is the fix turn
    await call("receive", { side: "claude", endpoint: R });
    await call("advise", { endpoint: R, requestId: r1.id, decision: "changes_requested", blocking: [{ title: "Print 3." }] });
    const result = await until(() => state().messages.find((m) => sameTo(m.toEndpoint, W) && m.kind === "review-result" && m.dispatch?.state === "sent"));
    const gen = entry().generation;
    await prompt(inlineText(result));
    fs.writeFileSync(path.join(work, "b.js"), "3\n");
    await stop("Prints 3.");
    const r2 = await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && state().links[m.linkId]?.roundOf === r1.linkId), 15000);
    assert.equal(entry().generation, gen, "a delivery isn't the user's prompt");
    assert.match(r2.text, new RegExp(`Round 2 of review ${r1.linkId}`));
    // the reviewer fails (an API error ends its turn): a note, not a wake
    process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS = "200"; // a short wait before it's sent again
    await call("wake_ack", { ids: [r2.id], at: Date.now() });
    await runHook("claude", "stopfail", { session_id: R.id, error: "rate_limit" });
    await until(() => notesFor().some((n) => /can't answer .*rate_limit[\s\S]*it is sent again once the reviewer can answer/.test(n.text)));
    assert.equal(state().messages.filter((m) => sameTo(m.toEndpoint, W) && m.kind === "failed").length, 0, "no failure wake");
    // sent again to the same reviewer, which gets it once it listens again
    const retry = await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && state().links[m.linkId]?.retry), 15000);
    assert.match(retry.text, /Check that the open blocking items are fixed/);
    assert.match(retry.text, new RegExp(`Retry of round 2 of review ${r1.linkId}: the previous attempt \\(${r2.linkId}\\) got no answer`));
    await call("receive", { side: "claude", endpoint: R });
    await call("advise", { endpoint: R, requestId: retry.id, decision: "approved" });
    // a tool approval the reviewer waits on: a note too
    await prompt("Go on.");
    fs.writeFileSync(path.join(work, "b.js"), "4\n");
    await stop("Went on.");
    const r3 = await until(() => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && state().links[m.linkId]?.everyTurn && state().links[m.linkId].active).at(-1), 15000);
    await call("wake_ack", { ids: [r3.id], at: Date.now() });
    await runHook("claude", "permission", { session_id: R.id, message: "Claude needs your permission to use Bash" });
    await until(() => notesFor().some((n) => /waiting for the user to approve a tool[\s\S]*alone on the first line of your reply, starting with ❗❗❗/.test(n.text)));
    assert.equal(state().messages.filter((m) => sameTo(m.toEndpoint, W) && m.kind === "waiting").length, 0, "no waiting wake");
    // the reviewer has every-turn auto mode too, reviewed by this chat: the
    // turn it spends answering a review isn't reviewed, so they don't go round
    await call("auto_set", { endpoint: R, on: true, everyTurn: true, reviewer: W });
    await sleep(20);
    await call("receive", { side: "claude", endpoint: R });
    await call("advise", { endpoint: R, requestId: r3.id, decision: "approved" });
    assert.ok(!notesFor().some((n) => /waiting for the user to approve a tool/.test(n.text)), "the waiting note goes once the answer is in");
    await runHook("claude", "stop", { session_id: R.id, cwd: work, last_assistant_message: "Reviewed it." });
    await until(() => events().some((e) => e.op === "turn_not_reviewed" && e.endpoint?.id === R.id && e.why === "answered a review"));
    assert.equal((state().auto[`claude:${R.id}`].jobs ?? []).length, 0);
    await call("auto_set", { endpoint: R, on: false });
    // a plain message on an open review's link that gets no answer: a note,
    // and the review isn't sent a second time
    await prompt("One more.");
    fs.writeFileSync(path.join(work, "b.js"), "5\n");
    await stop("One more done.");
    const r4 = await until(() => state().messages.find((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && /One more done\./.test(m.text)), 15000);
    const msg = await call("send", { endpoint: W, text: "Also check b.js.", linkId: r4.linkId });
    await call("wake_ack", { ids: [msg.id], at: Date.now() });
    const retries = () => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, R) && state().links[m.linkId]?.retry).length;
    const before = retries();
    await runHook("claude", "stopfail", { session_id: R.id, error: "rate_limit" });
    await until(() => notesFor().some((n) => new RegExp(`can't answer ${msg.id}`).test(n.text)));
    await sleep(500);
    assert.equal(retries(), before, "no second review for a message that failed");
    assert.equal(state().links[r4.linkId].active, true, "the review stays open");
    assert.ok(!notesFor().some((n) => new RegExp(`can't answer ${msg.id}[\\s\\S]*one of your turns`).test(n.text)), "told as a message, not a turn");
    await call("receive", { side: "claude", endpoint: R });
    await call("advise", { endpoint: R, requestId: r4.id, decision: "approved" });
    await call("auto_set", { endpoint: W, on: false });
    console.log("39 every turn, ChatGPT working: turns wait for the joined Claude reviewer, then go to it; the chat's folder used; deliveries aren't user prompts, so a fix turn is the next round; no Stop check; the reviewer's failure and approval wait come as notes");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// 40. auto mode at key moments, from ChatGPT: while its first review waits
// for a chat to join with the code, the Stop check says to remind the user of
// that code instead of asking for another review (once per code); the user's
// prompt clears what the check stopped a continued turn for
{
  const { fingerprint } = await import("../src/git.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-joinwait-"));
  try {
    fs.writeFileSync(path.join(work, "c.txt"), "1");
    const W = { app: "openai", id: "gpt-joinwait-40" };
    await call("auto_set", { endpoint: W, on: true, paths: [{ path: work, fp: fingerprint(work).hash, head: null }] });
    const first = await call("link_create", { primary: W, request: "first", autoReviewer: true });
    fs.writeFileSync(path.join(work, "c.txt"), "2");
    const stop = async (extra = {}) => {
      const r = await runHook("openai", "stop", { session_id: W.id, cwd: work, ...extra });
      return r.out ? JSON.parse(r.out) : null;
    };
    const b = await stop();
    assert.match(b?.reason ?? "", new RegExp(`review ${first.id} is waiting for a chat in the other app to join with its code ${first.joinCode}\\. Remind the user to paste it there`));
    assert.doesNotMatch(b.reason, /Ask for a review \(bridge_review\)/);
    assert.equal(await stop({ stop_hook_active: true }), null, "once per code");
    // the user's prompt clears the record of the continued turn too
    const chain = path.join(dir, "turns", `openai-${W.id}.auto-chain.json`);
    assert.ok(fs.existsSync(chain));
    await runHook("openai", "prompt", { session_id: W.id, cwd: work, prompt: "ok, I pasted it", turn_id: "j1" });
    assert.ok(!fs.existsSync(chain), "a user prompt clears it");
    await call("link_close", { linkId: first.id });
    await call("auto_set", { endpoint: W, on: false });
    console.log("40 key moments from ChatGPT: a waiting join code is recalled once instead of asking again; a user prompt clears the continued turn's record");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// 41. state from before advisor mode was removed: when an owner loads it,
// the advisor links close, each primary is told once, and what of theirs
// hasn't reached its chat is never sent nor woken (either direction, at any
// delivery stage); plain messages, one-off and every-turn reviews go as
// before; one already handed over can't be taken back, and its answer is
// refused; loaded again, nothing more happens
{
  const dir7 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-retire-"));
  try {
    const C1 = { app: "claude", id: "claude-advised" };
    const G1 = { app: "openai", id: "gpt-advisor" };
    const G2 = { app: "openai", id: "gpt-advised" };
    const C2 = { app: "claude", id: "claude-advisor" };
    const G3 = { app: "openai", id: "gpt-one-off" };
    const C3 = { app: "claude", id: "claude-every" };
    const G4 = { app: "openai", id: "gpt-every" };
    const old = Date.now() - 10 * 60_000;
    let n = 0;
    const msg = (to, kind, linkId, extra) => ({ id: `m${++n}`, from: to.app === "openai" ? "claude" : "openai", to: to.app, toEndpoint: to, kind, linkId, text: `${kind} ${n}`, ts: old, readAt: null, ...extra });
    const messages = [
      // C1's advisor G1: turns' reviews at every delivery stage
      msg(G1, "review-request", "L1"), // m1: not sent yet
      msg(G1, "review-request", "L1", { dispatch: { state: "sending", at: old } }),
      msg(G1, "review-request", "L1", { dispatch: { state: "checking", at: old, clientId: "c-3" } }),
      msg(G1, "review-request", "L1", { dispatch: { state: "resend", at: old, clientId: "c-4" } }),
      msg(G1, "review-request", "L1", { dispatch: { state: "unconfirmed", at: old, clientId: "c-5", error: "x" } }),
      msg(G1, "review-request", "L1", { dispatch: { state: "error", at: old, error: "x" } }),
      msg(G1, "review-request", "L1", { dispatch: { state: "sent", at: old }, readAt: old }), // m7: already in the thread
      msg(C1, "advisory", "L1"),
      msg(C1, "stop", "L1"),
      msg(G1, "message", "L1", { fromEndpoint: C1 }), // m10: a plain message
      // G2's advisor C2
      msg(C2, "review-request", "L2"),
      msg(G2, "advisory", "L2"),
      msg(G2, "stop", "L2", { dispatch: { state: "sending", at: old } }),
      // a one-off review and an every-turn one
      msg(G3, "review-request", "L3"), // m14
      msg(G4, "review-request", "L4"), // m15
    ];
    fs.writeFileSync(
      path.join(dir7, "state.json"),
      JSON.stringify({
        seq: 100, linkSeq: 4, auto: {}, messages,
        notes: [
          { id: "n1", linkId: "L1", to: C1, kind: "bridge", key: "L1:advisor-offline", text: "Your advisor isn't listening.", at: old, deliveredAt: null },
          { id: "n2", linkId: "L1", to: C1, kind: "advice", text: "Rename the helper.", at: old, deliveredAt: null },
          { id: "n3", linkId: "L3", to: C1, kind: "bridge", key: "L3:delivery:review-request", text: "A one-off review's note.", at: old, deliveredAt: null },
        ],
        links: {
          L1: { id: "L1", mode: "advisor", active: true, createdAt: old, primary: C1, advisor: G1, reviews: 7, advisories: [], generation: 3, lastPrompt: { turnId: "t", text: "x", at: old } },
          L2: { id: "L2", mode: "advisor", active: true, createdAt: old, primary: G2, advisor: C2, reviews: 1, advisories: [], generation: 1 },
          L3: { id: "L3", mode: "review", active: true, createdAt: old, primary: C1, advisor: G3, advisories: [], round: 1 },
          L4: { id: "L4", mode: "review", everyTurn: true, active: true, createdAt: old, primary: C3, advisor: G4, advisories: [], round: 1, generation: 0 },
        },
      }),
    );
    const env7 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir7, AGENT_REVIEW_BRIDGE_PORT: port(5), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1" };
    const st7 = () => JSON.parse(fs.readFileSync(path.join(dir7, "state.json"), "utf8"));
    const ev7 = () => fs.readFileSync(path.join(dir7, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const delivered = () => ev7().filter((e) => e.op === "fake-codex-deliver");
    const hook7 = (app, event, input, killAfter) =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, [hook, "--app", app, "--event", event], { env: env7 });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        if (killAfter) setTimeout(() => p.kill(), killAfter);
        p.on("close", (code) => resolve({ code, out }));
        p.stdin.end(JSON.stringify({ hook_event_name: event, cwd: dir7, ...input }));
      });
    // before any owner has taken the state: the hooks pass over what advisor
    // mode left (no wake with it, no stale status note)
    for (const C of [C1, C2]) assert.notEqual((await hook7("claude", "listen", { session_id: C.id }, 1500)).code, 2, `${C.id} isn't woken with an advisor leftover`);
    const before = JSON.parse((await hook7("claude", "prompt", { session_id: C1.id, prompt: "hi" })).out).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(before, /Your advisor isn't listening/, "an advisor link's status note isn't shown");
    assert.match(before, /Rename the helper/, "the advisor's own note is");
    // an owner takes the state, sends what it sends, runs `script`, and goes
    const load = (script = "") =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", `const b=await import(${JSON.stringify(brokerUrl)});await b.call("status");${script}await new Promise((r)=>setTimeout(r,1500));process.exit(0);`], { env: env7 });
        let o = "";
        p.stdout.on("data", (d) => (o += d));
        p.on("close", () => resolve(o));
      });
    const out = await load(`try{await b.call("advise",{endpoint:${JSON.stringify(G1)},requestId:"m7",decision:"approved"});console.log("answered")}catch(e){console.log(e.message)}`);
    const s1 = st7();
    assert.equal(s1.links.L1.active, false, "an advisor link is closed");
    assert.equal(s1.links.L2.active, false);
    assert.equal(s1.links.L1.lastPrompt, undefined, "and keeps no question");
    assert.equal(s1.links.L3.active, true, "a one-off review isn't");
    assert.equal(s1.links.L4.active, true, "nor an every-turn one");
    const told = (e) => s1.notes.filter((x) => sameTo(x.to, e) && /advisor link L\d was closed: advisor mode has been removed/.test(x.text));
    assert.equal(told(C1).length, 1, "the primary is told once");
    assert.equal(told(G2).length, 1);
    assert.match(told(C1)[0].text, /bridge_auto with on and every_turn/);
    assert.ok(!s1.notes.some((x) => x.id === "n1"), "an advisor link's status note no longer holds");
    assert.ok(s1.notes.some((x) => x.id === "n2"), "the advisor's own note stays (shown above)");
    assert.ok(s1.notes.some((x) => x.id === "n3"), "a one-off review's note stays");
    const byId = Object.fromEntries(s1.messages.map((m) => [m.id, m]));
    for (const id of ["m1", "m2", "m3", "m4", "m5", "m6", "m8", "m9", "m11", "m12", "m13"]) {
      assert.equal(byId[id].dropped, "advisor mode removed", `${id} taken out of delivery`);
      assert.ok(byId[id].readAt, `${id} counts as read: no wake`);
    }
    assert.equal(byId.m7.dropped, undefined, "one already in the thread can't be taken back");
    assert.match(out, /review request m7 belongs to a closed link/, "and its answer is refused");
    const sentTo = (who) => delivered().filter((e) => e.threadId === who.id).map((e) => e.text);
    assert.equal(sentTo(G1).length, 1, "the advisor thread gets only the plain message");
    assert.match(sentTo(G1)[0], /Message m10 \(link L1\)/);
    assert.equal(sentTo(G2).length, 0, "the advised ChatGPT chat gets nothing");
    assert.equal(sentTo(G3).length, 1, "a one-off review goes as before");
    assert.equal(sentTo(G4).length, 1, "and an every-turn one");
    const { pendingFor } = await import("../src/broker.mjs");
    assert.deepEqual(pendingFor(s1, C1), [], "nothing wakes the advised Claude chat");
    assert.deepEqual(pendingFor(s1, C2), [], "nor the Claude advisor");
    // loaded again: nothing more
    const notes = s1.notes.length;
    const sends = delivered().length;
    await load();
    assert.equal(st7().notes.length, notes, "no second note");
    assert.equal(delivered().length, sends, "nothing sent again");
    assert.equal(ev7().filter((e) => e.op === "advisor-retired").length, 1, "retired once");
    console.log("41 advisor mode's old state: links closed, each primary told once, nothing of theirs that hadn't reached its chat sent or woken (either direction, any delivery stage); plain messages, one-off and every-turn reviews go on; a handed-over one's answer refused; a second load changes nothing");
  } finally {
    fs.rmSync(dir7, { recursive: true, force: true });
  }
}

// 42. auto mode's pairing as a channel, outside any review: a Claude chat in
// auto mode (at key moments too) listens between turns, so the answer to
// what it asked its reviewer wakes it, as a review's does, and so does a
// message the reviewer starts on its own; with auto mode off it doesn't
// listen, also when that happens while it listens; a newer listener of the
// same chat takes over
{
  const P = { app: "claude", id: "claude-channel-asks" };
  const R = { app: "openai", id: "gpt-channel-answers" };
  await call("auto_set", { endpoint: P, on: true, reviewer: R });
  const ask = await call("send", { endpoint: P, text: "Why the trim?", channel: true });
  const listening = runHook("claude", "listen", { session_id: P.id }, { killAfter: 15000 });
  await sleep(1200);
  await call("send", { endpoint: R, text: "Tabs broke the parser.", replyTo: ask.id });
  const woke = await listening;
  assert.equal(woke.code, 2, "the answer wakes it");
  assert.match(woke.err, /CODEX: Message m\d+ \(auto mode\)\n\nTabs broke the parser\./);
  await until(() => state().messages.find((m) => m.replyTo === ask.id)?.readAt);
  const idle = runHook("claude", "listen", { session_id: P.id }, { killAfter: 15000 });
  await sleep(1200);
  await call("send", { endpoint: R, text: "One more thing: the CSV test.", channel: true, to: P });
  const woke2 = await idle;
  assert.equal(woke2.code, 2, "a message the reviewer starts on its own wakes the idle chat");
  assert.match(woke2.err, /One more thing: the CSV test\./);
  await call("auto_set", { endpoint: P, on: false });
  const off = await runHook("claude", "listen", { session_id: P.id });
  assert.equal(off.code, 0, "auto mode off: it doesn't listen");
  // handcrafted state (the hook reads only state.json), changed while it listens
  const listenOn = (over, ms, later) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-chanlisten-"));
    const s = (o) => ({ seq: 9, links: {}, notes: [], linkSeq: 0, endpoints: {}, messages: [], auto: { [`claude:${P.id}`]: { on: true, reviewer: R, paths: {}, since: 1 }, ...o.auto } });
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(s(over)));
    if (later) setTimeout(() => fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(s(later))), 1500);
    const start = () => {
      const p = spawn(process.execPath, [hook, "--app", "claude", "--event", "listen"], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d } });
      p.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: P.id }));
      return p;
    };
    const ended = (p, t0) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => p.kill(), ms);
        p.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, ms: Date.now() - t0 });
        });
      });
    return { d, start, ended, done: () => fs.rmSync(d, { recursive: true, force: true }) };
  };
  const on = listenOn({}, 2500);
  const waits = await on.ended(on.start(), Date.now());
  on.done();
  assert.notEqual(waits.code, 0, "auto mode on, nothing pending: it listens until it's stopped");
  const turnedOff = listenOn({}, 10_000, { auto: { [`claude:${P.id}`]: { on: false, reviewer: R, paths: {} } } });
  const stops = await turnedOff.ended(turnedOff.start(), Date.now());
  turnedOff.done();
  assert.equal(stops.code, 0, "auto mode turned off while it listens: it stops");
  assert.ok(stops.ms >= 1000 && stops.ms < 6000, `soon after (${stops.ms} ms)`);
  const two = listenOn({}, 10_000);
  const t0 = Date.now();
  const first = two.ended(two.start(), t0);
  await sleep(1500);
  const second = two.start();
  const replaced = await first;
  second.kill();
  two.done();
  assert.equal(replaced.code, 0, "a newer listener of the same chat takes over: the older one stops");
  assert.ok(replaced.ms < 8000, `at once (${replaced.ms} ms)`);
  console.log("42 auto mode's channel: a Claude chat in auto mode listens between turns, woken by its reviewer's answer and by a message the reviewer starts; off, it doesn't (also while it listens); a newer listener takes over");
}


// 43. before a repository's first commit, through the real hooks: a turn
// that only stages a file has that file in its review's own changes
{
  const { execFileSync } = await import("node:child_process");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-unborn-"));
  execFileSync("git", ["-C", work, "init", "-q"]);
  const C = { app: "claude", id: "claude-unborn" };
  const G = { app: "openai", id: "gpt-unborn" };
  await call("auto_set", { endpoint: C, on: true, everyTurn: true, reviewer: G });
  await runHook("claude", "prompt", { session_id: C.id, cwd: work, prompt: "Add the parser.", prompt_id: "u1" });
  fs.writeFileSync(path.join(work, "parser.js"), "export const parse = (s) => s;\n");
  execFileSync("git", ["-C", work, "add", "parser.js"]);
  await runHook("claude", "stop", { session_id: C.id, cwd: work, prompt_id: "u1", last_assistant_message: "Staged the parser." });
  const m = await until(() => state().messages.find((x) => x.kind === "review-request" && sameTo(x.toEndpoint, G) && /Staged the parser\./.test(x.text)), 15000);
  assert.match(m.text, /New staged files \(no commit yet\):\nparser\.js/, "the staged file is the turn's change");
  assert.doesNotMatch(m.text, /This turn's own changes: none\./);
  await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
  await call("auto_set", { endpoint: C, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("43 before the first commit, through the hooks: a turn that only staged a file has it in its own changes");
}

// 44. a message sent on a review that has since closed, to the chat auto
// mode pairs with: its sender listens for the answer after the review closed,
// and is woken by it
{
  const P = { app: "claude", id: "claude-link-message" };
  const R = { app: "openai", id: "gpt-link-message" };
  await call("auto_set", { endpoint: P, on: true, reviewer: R });
  const review = await call("link_create", { primary: P, advisor: R, request: "Review it." });
  const ask = await call("send", { endpoint: P, text: "One question about it." }); // on the open review
  assert.equal(ask.linkId, review.id);
  const req = await until(() => state().messages.find((m) => m.linkId === review.id && m.kind === "review-request"));
  await call("advise", { endpoint: R, requestId: req.id, decision: "approved" }); // the review closes
  await call("receive", { side: "claude", endpoint: P }); // its answer read: nothing else to wake it for
  const listening = runHook("claude", "listen", { session_id: P.id }, { killAfter: 15000 });
  await sleep(1200);
  await call("send", { endpoint: R, text: "The answer to your question.", replyTo: ask.id });
  const woke = await listening;
  assert.equal(woke.code, 2, "the answer wakes it");
  assert.match(woke.err, /The answer to your question\./);
  await call("auto_set", { endpoint: P, on: false });
  console.log("44 a message sent on a review since closed: its sender, paired with that chat, listens for the answer and is woken by it");
}

// 45. A Claude chat without a listener is busy, not closed, while it is still
// in a turn the bridge handed a message to (woken with it, or read with
// bridge_receive), until its Stop or an error ends that turn, and for at most
// 30 minutes after it was last active in it (handed one, or answered)
{
  const P = { app: "openai", id: "gpt-reach-busy" };
  const R = { app: "claude", id: "claude-reach-busy" };
  const reach = () => call("reach", { endpoint: R });
  const first = await call("link_create", { primary: P, advisor: R, request: "Review it." });
  const req = await until(() => state().messages.find((m) => m.linkId === first.id && m.kind === "review-request"));
  assert.deepEqual(await reach(), { listening: false, busy: false, hostId: null, seen: null }, "handed nothing yet: closed (and never seen calling)");
  await call("wake_ack", { ids: [req.id], at: Date.now() - 31 * 60_000 });
  assert.equal((await reach()).busy, false, "woken over 30 minutes ago and quiet since: no longer busy");
  await call("receive", { side: "claude", endpoint: R, id: req.id }); // read in a turn
  assert.equal((await reach()).busy, true, "handed one in a turn that hasn't ended");
  await call("advise", { endpoint: R, requestId: req.id, decision: "approved" });
  assert.equal((await reach()).busy, true, "answered, and the turn goes on");
  await call("turn_ok", { endpoint: R, at: Date.now() });
  assert.equal((await reach()).busy, false, "its Stop ended the turn");
  // an error ends the turn as well
  await sleep(5); // (handed after the Stop, not in the same millisecond)
  await call("link_create", { primary: P, advisor: R, request: "Review it again." });
  await call("receive", { side: "claude", endpoint: R });
  assert.equal((await reach()).busy, true);
  await call("turn_failed", { endpoint: R, at: Date.now(), error: "overloaded" });
  assert.equal((await reach()).busy, false, "an error ended the turn");
  // listening: reachable as before
  const listener = path.join(dir, "listeners", "claude-claude-reach-busy.json");
  fs.mkdirSync(path.dirname(listener), { recursive: true });
  fs.writeFileSync(listener, JSON.stringify({ pid: process.pid, startedAt: Date.now(), beat: Date.now() }));
  assert.deepEqual(await reach(), { listening: true, busy: false, hostId: null, seen: null });
  fs.rmSync(listener);
  console.log("45 a Claude chat without a listener is busy, not closed, from being handed a message in a turn until that turn ends (Stop or an error), for at most 30 minutes after it was last active");
}

// 46. a review sent to several reviewers: approved, and its paths with it,
// only once all approve; one result with all the answers; the next round
// goes to all of them, each told what the others said; a reviewer that
// stops reviewing is told as no answer; the requester's own unlink tells
// nothing; auto mode's extra reviewer by code is kept; not with every turn
{
  const P = { app: "claude", id: "claude-group" };
  const R1 = { app: "openai", id: "gpt-group-1" };
  const R2 = { app: "claude", id: "claude-group-reviewer" };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "arb-group-"));
  const requestOf = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request");
  const resultsOf = (to, linkId) => state().messages.filter((m) => sameTo(m.toEndpoint, to) && m.kind === "review-result" && m.linkId === linkId);
  await call("auto_set", { endpoint: P, on: true, reviewer: R1, extra: [{ endpoint: R2 }], paths: [{ path: work, fp: "start", head: null }] });
  const a = await call("link_create", { primary: P, advisor: R1, request: "Review it.", reqPaths: [{ path: work, fp: "v1", head: null }], also: [{ advisor: R2 }] });
  assert.deepEqual(a.group.map((g) => g.id), [a.id, a.group[1].id]);
  assert.match(requestOf(a.group[1].id).text, /This review has 2 reviewers/);
  await call("advise", { endpoint: R1, requestId: requestOf(a.id).id, decision: "approved" });
  assert.equal(resultsOf(P, a.id).length, 0, "nothing until all have answered");
  assert.equal(state().auto[`claude:${P.id}`].paths[work].approved, "start", "one approval approves nothing");
  const r2 = await call("advise", { endpoint: R2, requestId: requestOf(a.group[1].id).id, decision: "approved", note: "Fine by me." });
  assert.equal(r2.delivered, "group");
  const [res] = resultsOf(P, a.id);
  assert.equal(res.decision, "approved");
  assert.match(res.text, /All 2 reviewers approved/);
  assert.match(res.text, /Fine by me\./);
  assert.equal(state().auto[`claude:${P.id}`].paths[work].approved, "v1", "all approved: approved");
  assert.match(nextStep(res), /confirm the files are still as you submitted them/);
  // auto mode has two reviewers: an approval from fewer, or from others, approves nothing
  const solo = await call("link_create", { primary: P, advisor: R1, request: "Only you.", reqPaths: [{ path: work, fp: "v2", head: null }] });
  await call("advise", { endpoint: R1, requestId: requestOf(solo.id).id, decision: "approved" });
  assert.match(resultsOf(P, solo.id)[0].text, /This approval doesn't count/);
  assert.match(nextStep(resultsOf(P, solo.id)[0]), /This approval doesn't count/);
  // nor a plan: no go-ahead for one the agent consulted on by itself
  const plan = await call("link_create", { primary: P, advisor: R1, request: "Plan.", plan: true, noGate: true });
  await call("advise", { endpoint: R1, requestId: requestOf(plan.id).id, decision: "approved" });
  const planRes = resultsOf(P, plan.id)[0];
  assert.doesNotMatch(nextStep(planRes), /go on/);
  // as kept, for a listener of an older version that doesn't know `short`:
  // the warning comes first, and no go-ahead is in the message
  assert.ok(planRes.text.startsWith("This approval doesn't count"));
  assert.equal(planRes.noGate, undefined);
  assert.doesNotMatch(nextStep({ ...planRes, short: undefined }), /go on/);
  // one chat can't take two places
  await assert.rejects(call("auto_set", { endpoint: P, on: true, extra: [{ endpoint: R1 }] }), /two of auto mode's reviewer places/);
  // the answers all survive a long first one; what must be seen comes first
  const long = await call("link_create", { primary: P, advisor: R1, request: "Long.", also: [{ advisor: R2 }] });
  await call("advise", { endpoint: R1, requestId: requestOf(long.id).id, decision: "approved", note: "x".repeat(39_000) });
  await call("advise", { endpoint: R2, requestId: requestOf(long.group[1].id).id, decision: "changes_requested", blocking: [{ title: "SECOND-BLOCKER" }] });
  const longRes = resultsOf(P, long.id)[0];
  assert.match(longRes.text, /cut to fit/);
  assert.match(longRes.text, /SECOND-BLOCKER/);
  assert.equal((await call("receive", { side: "claude", endpoint: P, id: longRes.id })).messages[0].group, true, "receive keeps what the instruction needs");
  const R4 = { app: "openai", id: "gpt-group-other" };
  const other = await call("link_create", { primary: P, advisor: R1, request: "With another.", reqPaths: [{ path: work, fp: "v3", head: null }], also: [{ advisor: R4 }] });
  await call("advise", { endpoint: R1, requestId: requestOf(other.id).id, decision: "approved" });
  await call("advise", { endpoint: R4, requestId: requestOf(other.group[1].id).id, decision: "approved" });
  assert.equal(resultsOf(P, other.id)[0].decision, "approved");
  assert.equal(state().auto[`claude:${P.id}`].paths[work].approved, "v1", "neither a single reviewer nor a group without auto mode's own approves");
  // a path that changed while the request was put together is named, and not approved
  const drift = await call("link_create", { primary: P, advisor: R1, request: "Drift.", reqPaths: [{ path: work, fp: null, head: null }], also: [{ advisor: R2 }] });
  await call("advise", { endpoint: R1, requestId: requestOf(drift.id).id, decision: "approved" });
  await call("advise", { endpoint: R2, requestId: requestOf(drift.group[1].id).id, decision: "approved" });
  assert.match(resultsOf(P, drift.id)[0].text, new RegExp(`Not verified .*${work.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(state().auto[`claude:${P.id}`].paths[work].approved, "v1");

  // the other direction too: a ChatGPT chat with a Claude and a ChatGPT reviewer
  const Q = { app: "openai", id: "gpt-group-primary" };
  const b = await call("link_create", { primary: Q, advisor: R2, request: "Review this.", also: [{ advisor: R1 }] });
  const [b1, b2] = b.group.map((g) => g.id);
  await call("advise", { endpoint: R2, requestId: requestOf(b1).id, decision: "changes_requested", blocking: [{ title: "Off by one" }] });
  await call("advise", { endpoint: R1, requestId: requestOf(b2).id, decision: "approved", note: "Looks right." });
  const [bres] = resultsOf(Q, b1);
  assert.equal(bres.decision, "changes_requested");
  assert.match(bres.text, /Off by one/);
  assert.match(bres.text, /Looks right\./);
  assert.match(nextStep(bres), new RegExp(`round_of="${b1}"`));
  await assert.rejects(call("round_info", { primary: Q, roundOf: b2 }), /continue L/);
  const info = await call("round_info", { primary: Q, roundOf: b1 });
  assert.equal(info.round, 2);
  assert.equal(info.group.length, 2);
  assert.match(info.group[0].previous.others[0].text, /Looks right\./, "the first is told what the second said");
  assert.match(info.group[1].previous.others[0].text, /Off by one/, "and the second what the first said");
  await assert.rejects(call("link_continue", { primary: Q, roundOf: b1, requests: { [b1]: "Fixed." } }), /each reviewer/);
  const c = await call("link_continue", { primary: Q, roundOf: b1, requests: { [b1]: "Fixed it.", [b2]: "Fixed it." } });
  assert.equal(c.group.length, 2);
  assert.ok(c.group.every((g) => g.round === 2));
  assert.match(requestOf(c.group[1].id).text, /Round 2 of review .* 2 reviewers/);
  await assert.rejects(call("link_continue", { primary: Q, roundOf: b1, requests: { [b1]: "x", [b2]: "x" } }), /already continued/);

  // a reviewer that stops reviewing: no answer from it, nothing approved
  await call("advise", { endpoint: R1, requestId: requestOf(c.group[1].id).id, decision: "approved" });
  await call("link_close", { endpoint: R2 });
  const [cres] = resultsOf(Q, c.id);
  assert.equal(cres.decision, "failed");
  assert.match(cres.text, /not every reviewer answered/);
  assert.match(cres.text, /stopped reviewing/);
  assert.match(nextStep(cres), new RegExp(`round_of="${c.id}"`));
  assert.equal(state().auto[`claude:${P.id}`].extra[0].endpoint, null, "it isn't auto mode's extra reviewer any more");

  // A missing answer must not hide the other reviewer's blocking finding.
  const mixed = await call("link_create", { primary: Q, advisor: R1, request: "Review both.", also: [{ advisor: R2 }] });
  await call("advise", { endpoint: R1, requestId: requestOf(mixed.id).id, decision: "changes_requested", blocking: [{ title: "Lost update" }] });
  assert.equal(resultsOf(Q, mixed.id).length, 0);
  await call("link_close", { endpoint: R2 });
  const mixedResults = resultsOf(Q, mixed.id);
  assert.equal(mixedResults.length, 1);
  assert.equal(mixedResults[0].decision, "changes_requested");
  assert.match(mixedResults[0].text, /Lost update/);
  assert.match(mixedResults[0].text, /stopped reviewing/);

  // the requester stopping its own review: nothing to tell it
  const d = await call("link_create", { primary: Q, advisor: R1, request: "Again.", also: [{ advisor: R2 }] });
  await call("link_close", { endpoint: Q });
  assert.equal(resultsOf(Q, d.id).length, 0);
  await assert.rejects(call("round_info", { primary: Q, roundOf: d.id }), /closed/);
  await assert.rejects(call("link_create", { primary: Q, advisor: R1, request: "x", also: [{ advisor: R1 }] }), /named twice/);

  // auto mode's extra reviewer by code: the chat that joins stays it; the
  // same chat can't take two places of one review
  const R3 = { app: "claude", id: "claude-group-joiner" };
  await call("auto_set", { endpoint: P, on: true, extra: [{ joinReviewer: true }] });
  const slot = state().auto[`claude:${P.id}`].extra[0].slot;
  const e = await call("link_create", { primary: P, advisor: R1, request: "Review.", also: [{ advisor: null, autoExtra: slot }] });
  const code = e.group[1].joinCode;
  assert.ok(code);
  await assert.rejects(call("link_join", { code, endpoint: R1 }), /already reviews this/);
  const j = await call("link_join", { code, endpoint: R3 });
  assert.equal(j.group, e.id);
  assert.deepEqual(state().auto[`claude:${P.id}`].extra[0].endpoint, R3);
  // paired: the extra reviewer can message the chat it reviews
  assert.ok(sameTo((await call("send_target", { endpoint: R3 })).to, P));
  await call("link_close", { endpoint: P });
  // a code for a place replaced since binds nothing; a lead and an unrelated
  // chat don't stand in for a place not filled yet
  await call("auto_set", { endpoint: P, on: true, extra: [{ joinReviewer: true }] });
  const oldSlot = state().auto[`claude:${P.id}`].extra[0].slot;
  const f = await call("link_create", { primary: P, advisor: R1, request: "Old code.", also: [{ advisor: null, autoExtra: oldSlot }] });
  await call("auto_set", { endpoint: P, on: true, extra: [{ joinReviewer: true }] });
  await call("link_join", { code: f.group[1].joinCode, endpoint: R3 });
  assert.equal(state().auto[`claude:${P.id}`].extra[0].endpoint, null, "the old code didn't take the new place");
  await call("advise", { endpoint: R1, requestId: requestOf(f.id).id, decision: "approved" });
  await call("advise", { endpoint: R3, requestId: requestOf(f.group[1].id).id, decision: "approved" });
  assert.equal(resultsOf(P, f.id)[0].short, true, "its approval doesn't count");
  assert.equal((await call("auto_extra", { endpoint: P, slot: oldSlot, reviewer: R4 })).stale, true, "nor a chat made for the old place");
  assert.equal((await call("auto_reviewer", { endpoint: P, reviewer: R4, vacant: true })).stale, true, "a main reviewer chosen meanwhile stays");
  assert.ok(sameTo(state().auto[`claude:${P.id}`].reviewer, R1));
  await call("link_close", { endpoint: P });
  // two first reviews waiting for the main reviewer's code: the one whose
  // code is joined goes on, the other ends as a whole
  await call("auto_set", { endpoint: P, on: false });
  await call("auto_set", { endpoint: P, on: true, joinReviewer: true, extra: [{ endpoint: R2 }] });
  const g1 = await call("link_create", { primary: P, request: "First try.", autoReviewer: true, also: [{ advisor: R2 }] });
  const g2 = await call("link_create", { primary: P, request: "Second try.", autoReviewer: true, also: [{ advisor: R2 }] });
  await call("advise", { endpoint: R2, requestId: requestOf(g1.group[1].id).id, decision: "approved" });
  const R5 = { app: "claude", id: "claude-group-main" };
  await call("link_join", { code: g2.joinCode, endpoint: R5 });
  assert.equal(state().links[g1.id].groupDone, true, "the superseded review ended");
  assert.ok(g1.group.every((g) => !state().links[g.id].active));
  await assert.rejects(call("auto_set", { endpoint: P, on: true, everyTurn: true }), /extra reviewers/);
  await call("link_close", { endpoint: P });
  await call("auto_set", { endpoint: P, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("46 several reviewers: approved only once all approve, one result; the next round to all, each told the others' answers; a reviewer leaving is no answer; extras by code kept");
}

// 47. a review with several reviewers whose member record is gone (pruned):
// it counts as no answer, so the rest can't approve without it
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-roster-"));
  try {
    const P = { app: "claude", id: "claude-roster" };
    const R1 = { app: "openai", id: "gpt-roster" };
    const old = Date.now() - 60_000;
    fs.writeFileSync(
      path.join(d, "state.json"),
      JSON.stringify({
        seq: 10, linkSeq: 2, auto: {}, notes: [],
        messages: [{ id: "m1", from: "claude", to: "openai", toEndpoint: R1, kind: "review-request", linkId: "L1", text: "Review it.", ts: old, readAt: old, dispatch: { state: "sent", at: old } }],
        links: { L1: { id: "L1", mode: "review", active: true, createdAt: old, primary: P, advisor: R1, advisories: [], round: 1, group: "L1", members: ["L1", "L2"] } },
      }),
    );
    const script = `const b = await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)});
      await b.call("advise", { endpoint: ${JSON.stringify(R1)}, requestId: "m1", decision: "approved" });
      process.exit(0);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(6) }, encoding: "utf8", timeout: 20_000 });
    const st = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
    const res = st.messages.find((m) => m.kind === "review-result" && m.linkId === "L1");
    assert.equal(res.decision, "failed");
    assert.match(res.text, /no longer keeps its record/);
    // a lead that answered over a week ago is kept while another member still waits
    const week = Date.now() - 8 * 24 * 3600_000;
    fs.writeFileSync(
      path.join(d, "state.json"),
      JSON.stringify({
        seq: 10, linkSeq: 2, auto: {}, notes: [], messages: [],
        links: {
          L1: { id: "L1", mode: "review", active: false, closedAt: week, decision: "approved", createdAt: week, primary: P, advisor: R1, advisories: [{ at: week, decision: "approved", text: "[APPROVED]" }], round: 1, group: "L1", members: ["L1", "L2"] },
          L2: { id: "L2", mode: "review", active: true, createdAt: week, primary: P, advisor: null, joinCode: "abc123", advisories: [], round: 1, group: "L1", request: "Review it." },
        },
      }),
    );
    const R2 = { app: "openai", id: "gpt-roster-2" };
    const script2 = `const b = await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)});
      await b.call("link_join", { code: "abc123", endpoint: ${JSON.stringify(R2)} });
      const st = JSON.parse((await import("node:fs")).readFileSync(${JSON.stringify(path.join(d, "state.json"))}, "utf8"));
      const req = st.messages.find((m) => m.linkId === "L2" && m.kind === "review-request");
      await b.call("advise", { endpoint: ${JSON.stringify(R2)}, requestId: req.id, decision: "approved" });
      process.exit(0);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script2], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(6) }, encoding: "utf8", timeout: 20_000 });
    const st2 = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
    assert.equal(st2.messages.find((m) => m.kind === "review-result" && m.linkId === "L1")?.decision, "approved", "settled with the kept lead");
    // kept state naming one chat in two places: its approval counts for nothing
    const since = Date.now() - 60_000;
    fs.writeFileSync(
      path.join(d, "state.json"),
      JSON.stringify({
        seq: 10, linkSeq: 1, notes: [],
        auto: { [`claude:${P.id}`]: { on: true, since, paths: { "/nowhere": { approved: "a", base: null } }, turns: 0, reviewer: R1, extra: [{ slot: "x1", endpoint: R1 }], generation: 0 } },
        messages: [{ id: "m1", from: "claude", to: "openai", toEndpoint: R1, kind: "review-request", linkId: "L1", text: "Review it.", ts: old, readAt: old, dispatch: { state: "sent", at: old } }],
        links: { L1: { id: "L1", mode: "review", active: true, createdAt: old, primary: P, advisor: R1, advisories: [], round: 1, autoSince: since, reqPaths: [{ path: "/nowhere", fp: "b", head: null }] } },
      }),
    );
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(6) }, encoding: "utf8", timeout: 20_000 });
    const st3 = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
    assert.equal(st3.messages.find((m) => m.kind === "review-result")?.short, true);
    assert.equal(st3.auto[`claude:${P.id}`].paths["/nowhere"].approved, "a", "nothing approved");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
  console.log("47 a group member whose record is gone counts as no answer; an answered lead is kept while another member waits");
}

// 48. a save between reading a path for the request and its fingerprint
// leaves that path unverified: its approval approves nothing
{
  const { describePath } = await import("../src/request.mjs");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-fresh-"));
  try {
    const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
    g("init", "-q");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    g("add", ".");
    g("commit", "-q", "-m", "init");
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    const auto = { paths: {} };
    const steady = describePath(repo, { auto, includeDiff: true, diffRoom: 10_000 });
    assert.ok(steady.reqPath.fp, "unchanged while read: verified");
    const saved = describePath(repo, { auto, includeDiff: true, diffRoom: 10_000, afterRead: () => fs.writeFileSync(path.join(repo, "a.txt"), "three\n") });
    assert.match(saved.section.diff, /\+two/, "the pasted diff is the earlier content");
    assert.equal(saved.reqPath.fp, null, "saved in between: unverified");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
  console.log("48 a save between the pasted diff and the fingerprint leaves the path unverified");
}

// 49. after the third [CHANGES REQUESTED] in a row the requester is told to
// ask the user, not for another round (on a wake and on bridge_receive
// alike); a round with no answer doesn't count, and its retry carries the
// count on; the hard cap is 6 by default and its message comes first; the
// next round still goes if the user wants it
{
  const RQ = { app: "claude", id: "claude-soft" };
  const RV = { app: "claude", id: "claude-soft-reviewer" };
  const requestOf = (linkId) => state().messages.find((m) => m.kind === "review-request" && m.linkId === linkId);
  const resultOf = (linkId) => state().messages.find((m) => m.kind === "review-result" && m.linkId === linkId);
  const reject = (linkId) => call("advise", { endpoint: RV, requestId: requestOf(linkId).id, decision: "changes_requested", blocking: [{ title: "fix it" }] });
  const l1 = await call("link_create", { primary: RQ, advisor: RV, request: "Code." });
  await reject(l1.id);
  const l2 = await call("link_continue", { primary: RQ, roundOf: l1.id, request: "Round 2." });
  assert.match(requestOf(l2.id).text, /Check that the open blocking items are fixed and what the fixes touched/, "a later round says what it checks");
  // round 2 gets no answer (an error ends the reviewer's turn): a failure, then its retry
  await call("receive", { side: "claude", endpoint: RV });
  await call("turn_failed", { endpoint: RV, at: Date.now(), error: "overloaded" });
  assert.equal(state().links[l2.id].decision, "failed");
  const l2b = await call("link_continue", { primary: RQ, roundOf: l2.id, request: "Round 2 again." });
  assert.equal(l2b.round, 2, "a retry keeps the round");
  await reject(l2b.id);
  assert.doesNotMatch(nextStep(resultOf(l2b.id)), /don't ask for another round/, "a failed round isn't a rejection");
  assert.match(nextStep(resultOf(l2b.id)), new RegExp(`round_of="${l2b.id}"`));
  const l3 = await call("link_continue", { primary: RQ, roundOf: l2b.id, request: "Round 3." });
  await reject(l3.id);
  const res3 = resultOf(l3.id);
  assert.ok(res3.softStop);
  assert.match(nextStep(res3), /Changes requested for the third round in a row: don't ask for another round\. Tell the user/);
  assert.doesNotMatch(nextStep(res3), /round_of=/);
  const got = (await call("receive", { side: "claude", endpoint: RQ })).messages.find((m) => m.id === res3.id);
  assert.equal(nextStep(got), nextStep(res3), "bridge_receive gives the same step");
  // the user wants more: rounds 4 to 6 still go, then the hard cap
  let prev = l3.id;
  for (const r of [4, 5, 6]) {
    const l = await call("link_continue", { primary: RQ, roundOf: prev, request: `Round ${r}.` });
    assert.equal(l.round, r);
    await reject(l.id);
    if (r < 6) assert.match(nextStep(resultOf(l.id)), new RegExp(`the ${["fourth", "fifth"][r - 4]} round in a row`));
    prev = l.id;
  }
  assert.match(nextStep(resultOf(prev)), /last round allowed/, "the hard cap's message comes first");
  assert.equal(resultOf(prev).softStop, 6, "the count travels with the result");
  await assert.rejects(call("link_continue", { primary: RQ, roundOf: prev, request: "Round 7." }), /6 rounds without approval/);
  console.log("49 the third [CHANGES REQUESTED] in a row: ask the user (wake and bridge_receive alike); no answer doesn't count; the hard cap is 6");
}

// 50. the same with several reviewers: the group's verdicts count, not its
// members' rounds, so a group round with no answer and its retry don't stop
// it early
{
  const P = { app: "claude", id: "claude-soft-group" };
  const R1 = { app: "openai", id: "gpt-soft-group-1" };
  const R2 = { app: "openai", id: "gpt-soft-group-2" };
  const requestOf = (linkId) => state().messages.find((m) => m.kind === "review-request" && m.linkId === linkId);
  const resultOf = (linkId) => state().messages.find((m) => m.kind === "review-result" && m.linkId === linkId);
  const say = (to, linkId, decision) => call("advise", { endpoint: to, requestId: requestOf(linkId).id, decision, ...(decision === "changes_requested" && { blocking: [{ title: "fix it" }] }) });
  const next = (gid, text) => {
    const ids = state().links[gid].members;
    return call("link_continue", { primary: P, roundOf: gid, requests: Object.fromEntries(ids.map((id) => [id, text])) });
  };
  // round 1: one approves, the other doesn't answer
  const a = await call("link_create", { primary: P, advisor: R1, request: "Review.", also: [{ advisor: R2 }] });
  await say(R1, a.id, "approved");
  await call("link_close", { linkId: a.group[1].id });
  assert.equal(resultOf(a.id).decision, "failed");
  // the retry, then two group rejections: the first approver's own round is 2 and then 3 by now
  const b = await next(a.id, "Again.");
  await say(R1, b.id, "changes_requested");
  await say(R2, b.group[1].id, "changes_requested");
  assert.ok(!resultOf(b.id).softStop);
  const c = await next(b.id, "Fixed.");
  assert.match(requestOf(c.group[1].id).text, /Check that the earlier blocking items \(yours and the other reviewers'\) are fixed/);
  await say(R1, c.id, "changes_requested");
  await say(R2, c.group[1].id, "approved");
  assert.ok(!resultOf(c.id).softStop, "two group rejections: not yet");
  assert.match(nextStep(resultOf(c.id)), new RegExp(`round_of="${c.id}"`));
  const d = await next(c.id, "Fixed again.");
  await say(R1, d.id, "changes_requested");
  await say(R2, d.group[1].id, "changes_requested");
  assert.ok(resultOf(d.id).softStop, "the third group rejection");
  assert.match(nextStep(resultOf(d.id)), /third round in a row: don't ask for another round/);
  // A failed turn keeps that reviewer's round, even if the other reviewer answered.
  const R3 = { app: "claude", id: "claude-group-retry" };
  const retryAfterFailure = async (group, decision = "approved") => {
    await say(R1, group.id, decision);
    await call("receive", { side: "claude", endpoint: R3 });
    await call("turn_failed", { endpoint: R3, at: Date.now(), error: "overloaded" });
    assert.equal(state().links[group.group[1].id].decision, "failed");
    return next(group.id, "Again.");
  };
  const first = await call("link_create", { primary: P, advisor: R1, request: "Review.", also: [{ advisor: R3 }] });
  const retry = await retryAfterFailure(first);
  const firstText = requestOf(retry.group[1].id).text;
  assert.match(firstText, /^Retry of round 1 /);
  assert.doesNotMatch(firstText, /Answer each point|earlier blocking items/);
  await say(R1, retry.id, "approved");
  await say(R3, retry.group[1].id, "changes_requested");
  const second = await retryAfterFailure(await next(retry.id, "Fixed."));
  const secondText = requestOf(second.group[1].id).text;
  assert.match(secondText, /^Retry of round 2 /);
  assert.match(secondText, /Check that the earlier blocking items \(yours and the other reviewers'\) are fixed/);
  await say(R1, second.id, "approved");
  await say(R3, second.group[1].id, "approved");
  const mixed = await call("link_create", { primary: P, advisor: R1, request: "Review.", also: [{ advisor: R3 }] });
  const again = await retryAfterFailure(mixed, "changes_requested");
  const mixedText = requestOf(again.group[1].id).text;
  assert.match(mixedText, /^Retry of round 1 /);
  assert.equal(mixedText.match(/Answer each point/g)?.length, 1);
  assert.match(mixedText, /Check that the earlier blocking items \(yours and the other reviewers'\) are fixed/);
  await say(R1, again.id, "approved");
  await say(R3, again.group[1].id, "approved");
  // the same once both have failed since: the round-1 reviewer still gets a
  // first review with the group's rules, and the other's last real findings
  // ahead of a long failure
  const RA = { app: "claude", id: "claude-group-reject" };
  const failTurn = async (ep, error = "overloaded") => {
    await call("receive", { side: "claude", endpoint: ep });
    await call("turn_failed", { endpoint: ep, at: Date.now(), error });
  };
  const g1 = await call("link_create", { primary: P, advisor: RA, request: "Review.", also: [{ advisor: R3 }] });
  await say(RA, g1.id, "changes_requested");
  await failTurn(R3);
  const g2 = await next(g1.id, "Fixed.");
  assert.match(requestOf(g2.group[1].id).text, /^Retry of round 1 .*This is your first review of this work: review all of it\. Answer each point/);
  await failTurn(RA, "E".repeat(1600));
  await failTurn(R3);
  assert.equal(resultOf(g2.id).decision, "failed", "both failed: the group failed");
  const shown = earlier((await call("round_info", { primary: P, roundOf: g2.id })).group[1].previous);
  assert.match(shown, /Its last answer \(L\d+\):\n\[CHANGES REQUESTED\][\s\S]*fix it[\s\S]*Its latest attempt: No answer/, "the last real findings first");
  const g3 = await next(g2.id, "Again.");
  assert.match(requestOf(g3.group[1].id).text, /This is your first review of this work/);
  console.log("50 several reviewers: the group's rejections count; no answer and its retry don't stop it early");
}

// 51. auto mode reviewing every turn: an approval with only should_fix
// items comes in full, not as one line; the third [CHANGES REQUESTED] in a row
// stops the loop (default cap 6), so the turn that asks the user isn't
// reviewed as round 4, until the user writes
{
  const { execFileSync } = await import("node:child_process");
  const { fingerprint } = await import("../src/git.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-every-soft-"));
  try {
    const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
    g("init", "-q");
    fs.writeFileSync(path.join(work, "a.js"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    const head = g("rev-parse", "HEAD").trim();
    const C = { app: "claude", id: "claude-every-51" };
    const G = { app: "openai", id: "gpt-every-51" };
    const entry = () => state().auto[`claude:${C.id}`];
    await call("auto_set", { endpoint: C, on: true, everyTurn: true, reviewer: G, paths: [{ path: work, fp: fingerprint(work).hash, head }] });
    let turn = 0;
    const prompt = (p) => runHook("claude", "prompt", { session_id: C.id, cwd: work, prompt: p, prompt_id: `t${++turn}` });
    const stop = (last) => runHook("claude", "stop", { session_id: C.id, cwd: work, prompt_id: `t${turn}`, last_assistant_message: last });
    const reviews = () => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G) && state().links[m.linkId]?.everyTurn);
    const reviewOf = (n) => until(() => reviews()[n], 15000);
    const answer = (m, decision, extra = {}) => call("advise", { endpoint: G, requestId: m.id, decision, ...(decision === "changes_requested" && { blocking: [{ title: "Handle the empty case." }] }), ...extra });
    const toC = (kind) => state().messages.filter((m) => sameTo(m.toEndpoint, C) && m.kind === kind);
    const notesFor = () => state().notes.filter((n) => sameTo(n.to, C) && !n.deliveredAt);
    await prompt("Make a.js print 2.");
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    await stop("Done.");
    await answer(await reviewOf(0), "approved", { shouldFix: [{ title: "Name the constant." }] });
    assert.ok(notesFor().some((n) => n.kind === "review" && /Should fix[\s\S]*Name the constant\./.test(n.text)), "should_fix alone: in full");
    assert.ok(!notesFor().some((n) => /^Your reviewer approved the turn in review L\d+\.$/.test(n.text)), "not one line");
    // three rejections in a row, each answered by a fix turn
    await prompt("Now the hard part.");
    for (const [i, v] of [[1, "3"], [2, "4"], [3, "5"]]) {
      fs.writeFileSync(path.join(work, "a.js"), `${v}\n`);
      await stop(`Try ${i}.`);
      await answer(await reviewOf(i), "changes_requested");
      if (i < 3) await prompt(`<task-notification>\n<task-id>w${i}</task-id>\n</task-notification>`);
    }
    assert.equal(toC("stop").length, 1, "the third rejection stops the loop");
    assert.equal(entry().stopped, true);
    assert.match(nextStep(toC("stop")[0]), /Stop the fix loop now: tell the user/);
    const n = reviews().length;
    await prompt("<task-notification>\n<task-id>w3</task-id>\n</task-notification>");
    await stop("Asking the user what to do.");
    await sleep(1500);
    assert.equal(reviews().length, n, "the turn that asks the user isn't reviewed as round 4");
    await prompt("Do it the other way.");
    await until(() => entry().stopped === false);
    await call("auto_set", { endpoint: C, on: false });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log("51 every turn: a should_fix-only approval comes in full; the third rejection in a row stops the loop until the user writes");
}

// 52. the cleanup's broker side: a list's token for one chat, used once,
// only after a newer prompt of the user's; a chat that came into use after
// the list is kept; the chats being deleted can't be taken by any review
// meanwhile; once done they leave the bridge's records
{
  const U = { app: "claude", id: "claude-cleans" };
  const G1 = { app: "openai", id: "gpt-made-1" };
  const G2 = { app: "openai", id: "gpt-made-2" };
  await call("reviewer_chat", { endpoint: G1 });
  await call("reviewer_chat", { endpoint: G2 });
  const st = await call("cleanup_protected", { endpoint: U });
  assert.ok(st.codex.includes("gpt-made-1") && st.codex.includes("gpt-made-2"), "the ChatGPT threads the bridge made are remembered");
  const items = [{ kind: "codex", id: "gpt-made-1" }, { kind: "codex", id: "gpt-made-2" }];
  const { token } = await call("cleanup_begin", { endpoint: U, items, userAt: 100 });
  await assert.rejects(call("cleanup_take", { endpoint: { app: "claude", id: "other" }, token, userAt: 200 }), /made in another chat/);
  await assert.rejects(call("cleanup_take", { endpoint: U, token, userAt: 100 }), /hasn't answered since the list/);
  // G2 comes into use after the list
  const busy = await call("link_create", { primary: { app: "claude", id: "someone" }, advisor: G2, request: "Look." });
  const t = await call("cleanup_take", { endpoint: U, token, userAt: 200 });
  assert.deepEqual([t.take, t.skipped], [["codex:gpt-made-1"], ["codex:gpt-made-2"]]);
  await assert.rejects(call("cleanup_take", { endpoint: U, token, userAt: 300 }), /unknown/, "used once");
  // being deleted: no review may take it
  await assert.rejects(call("link_create", { primary: { app: "claude", id: "someone" }, advisor: G1, request: "x" }), /being deleted by the cleanup command/);
  await assert.rejects(call("auto_set", { endpoint: { app: "claude", id: "someone-auto" }, on: true, reviewer: G1 }), /being deleted/);
  const code = await call("link_create", { primary: { app: "claude", id: "someone" }, request: "by code" });
  await assert.rejects(call("link_join", { code: code.joinCode, endpoint: G1 }), /being deleted/);
  await call("cleanup_done", { token, gone: ["codex:gpt-made-1"] });
  assert.ok(!state().reviewerChats["openai:gpt-made-1"] && state().reviewerChats["openai:gpt-made-2"], "only what went leaves the records");
  await call("link_join", { code: code.joinCode, endpoint: G1 }); // free again
  // a ChatGPT thread goes with its spawned threads: kept if one of them is in
  // use, and they are reserved with it; a list is for one app; one whose
  // outcome isn't known stays reserved
  const K = { app: "openai", id: "gpt-kid" };
  const kidBusy = await call("link_create", { primary: { app: "claude", id: "someone" }, advisor: K, request: "Look." });
  const t2 = (await call("cleanup_begin", { endpoint: U, app: "codex", items: [{ kind: "codex", id: "gpt-parent", name: "p", kids: ["gpt-kid"] }], userAt: 400 })).token;
  assert.deepEqual((await call("cleanup_take", { endpoint: U, token: t2, userAt: 500 })).skipped, ["codex:gpt-parent"]);
  await call("link_close", { linkId: kidBusy.id });
  const t3 = (await call("cleanup_begin", { endpoint: U, app: "codex", items: [{ kind: "codex", id: "gpt-parent", name: "p", kids: ["gpt-kid"] }], userAt: 600 })).token;
  await assert.rejects(call("cleanup_take", { endpoint: U, token: t3, app: "gemini", userAt: 700 }), /that list was for codex, not gemini/);
  const took = await call("cleanup_take", { endpoint: U, token: t3, userAt: 700 });
  assert.deepEqual([took.take, took.kids], [["codex:gpt-parent"], { "gpt-parent": ["gpt-kid"] }]);
  await assert.rejects(call("link_create", { primary: { app: "claude", id: "someone" }, advisor: K, request: "x" }), /being deleted/, "its spawned thread is reserved too");
  await call("cleanup_done", { token: t3, unknown: ["codex:gpt-parent"] });
  await assert.rejects(call("link_create", { primary: { app: "claude", id: "someone" }, advisor: { app: "openai", id: "gpt-parent" }, request: "x" }), /being deleted/, "not known: still reserved");
  for (const l of [busy.id, code.id]) await call("link_close", { linkId: l });
  console.log("52 cleanup in the broker: a token per chat and list, once, after the user's answer; in-use chats kept; reserved chats refused by every review path; records pruned after");
}

done();
