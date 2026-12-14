// End-to-end test of links and hooks, continued from test-link.mjs.
// Tests 32 to 38; shared set-up and helpers in link-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { linkKit } from "./link-kit.mjs";

const { port, dir, sleep, sameTo, brokerUrl, hook, events, state, until, runHook, done, CLAUDE, GPT, CLAUDE2 } = linkKit(import.meta.filename);
const { call, inlineText, nextStep } = await import("../src/broker.mjs");
// this process owns the broker from the start, with a state.json (as the tests before this part left one)
await call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" });
await call("link_close", { endpoint: { app: "claude", id: "probe" } });
let r;

// 32. status lists open links and the few closed in the last hour; older
// ones are only counted, and internal fields stay out
{
  const S = { app: "claude", id: "claude-status" };
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const { id } = await call("link_create", { primary: S, request: `r${i}`, reqPaths: [{ path: "/x", fp: "f", head: "h" }] });
    ids.push(id);
  }
  for (const id of ids.slice(0, 7)) await call("link_close", { linkId: id });
  const st = await call("status", { endpoint: S });
  assert.equal(st.links.filter((l) => l.active).length, 1, "the open one");
  assert.equal(st.links.filter((l) => !l.active).length, 5, "at most 5 recently closed");
  assert.equal(st.olderLinks, 2, "the rest counted");
  assert.ok(st.links.every((l) => !("reqPaths" in l) && !("request" in l)));
  await call("link_close", { linkId: ids[7] });
  console.log("32 status: open links and at most 5 closed in the last hour; older ones counted");
}

// 33. auto mode's rules: in full when a session starts again (a compaction may
// have lost them), short but complete with each prompt; a deleted tracked
// folder is named as gone, and its approved deletion ends the check
{
  const { fingerprint } = await import("../src/git.mjs");
  const B = { app: "claude", id: "claude-rules" };
  const R = { app: "openai", id: "gpt-rules" };
  const gone = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-gone-"));
  fs.writeFileSync(path.join(gone, "f.txt"), "x");
  await call("auto_set", { endpoint: B, on: true, paths: [{ path: gone, fp: fingerprint(gone).hash, head: null }] });
  const start = await runHook("claude", "start", { session_id: B.id, source: "compact" });
  const ctx = JSON.parse(start.out).hookSpecificOutput;
  assert.equal(ctx.hookEventName, "SessionStart");
  assert.match(ctx.additionalContext, /Get its approval at the moments that matter, not at every small step/, "the full rules");
  const prompt = await runHook("claude", "prompt", { session_id: B.id, prompt: "next step" });
  const pctx = JSON.parse(prompt.out).hookSpecificOutput.additionalContext;
  assert.match(pctx, /Auto mode is on: get the reviewer's approval \(bridge_review\) before settling or changing a direction/);
  assert.match(pctx, /Pass own_initiative=true only for a plan you chose to consult on/);
  assert.doesNotMatch(pctx, /not at every small step/, "not the full rules with every prompt");
  // a deleted tracked folder
  fs.rmSync(gone, { recursive: true, force: true });
  const blocked = JSON.parse((await runHook("claude", "stop", { session_id: B.id })).out);
  assert.match(blocked.reason, /agent-review-bridge-gone-\w+ \(no longer there\)/);
  const l = await call("link_create", { primary: B, advisor: R, request: "deleted it", reqPaths: [{ path: gone, fp: fingerprint(gone).hash, head: null }] });
  await call("advise", { endpoint: R, requestId: state().messages.find((m) => m.linkId === l.id).id, decision: "approved" });
  assert.equal((await runHook("claude", "stop", { session_id: B.id })).out, "", "the approved deletion ends the check");
  await call("auto_set", { endpoint: B, on: false });
  assert.equal((await runHook("claude", "start", { session_id: B.id, source: "resume" })).out, "", "auto mode off: nothing at session start");
  console.log("33 auto mode rules: in full at session start, short with each prompt; a deleted folder named as gone until its deletion is approved");
}

// 34. a Claude chat reviewing for others gets, when its session starts again,
// the reviews still waiting for its answer and its role; with auto mode on,
// its full rules too; with nothing open, nothing
{
  const C = { app: "claude", id: "claude-reviewing" };
  const asker = { app: "openai", id: "gpt-asker-34" };
  const a = await call("link_create", { primary: asker, advisor: C, request: "first" });
  const b = await call("link_create", { primary: asker, advisor: C, request: "second" });
  const idOf = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request").id;
  await call("auto_set", { endpoint: C, on: true });
  const out = JSON.parse((await runHook("claude", "start", { session_id: C.id, source: "compact" })).out).hookSpecificOutput.additionalContext;
  assert.match(out, /not at every small step/, "auto mode's full rules");
  assert.match(out, new RegExp(`Reviews waiting for your answer: ${idOf(a.id)} from openai chat gpt-asker-34 \\(link ${a.id}\\); ${idOf(b.id)} from openai chat gpt-asker-34 \\(link ${b.id}\\)`));
  assert.match(out, /read it again with bridge_receive and its id\. As the reviewer: read-only/);
  await call("auto_set", { endpoint: C, on: false });
  await call("advise", { endpoint: C, requestId: idOf(a.id), decision: "approved" });
  await call("advise", { endpoint: C, requestId: idOf(b.id), decision: "approved" });
  assert.equal((await runHook("claude", "start", { session_id: C.id, source: "resume" })).out, "", "nothing waiting, auto mode off: nothing");
  console.log("34 a Claude reviewer's session start lists the reviews waiting for it with its role, plus auto mode's rules when on");
}

// bridge_read_chat's gate: a chat the bridge created to review stays
// refused after its link closes; one that joined only while its link is open
{
  const made = { app: "openai", id: "gpt-made-reviewer" };
  const joined = { app: "openai", id: "gpt-joined-reviewer" };
  const P = { app: "claude", id: "claude-gate" };
  assert.ok((await call("read_chat_allowed", { endpoint: P })).allowed, "an ordinary chat may read");
  await call("reviewer_chat", { endpoint: made });
  const a = await call("link_create", { primary: P, advisor: made, request: "x" });
  const b = await call("link_create", { primary: P, advisor: joined, request: "x" });
  assert.ok(!(await call("read_chat_allowed", { endpoint: made })).allowed);
  assert.ok(!(await call("read_chat_allowed", { endpoint: joined })).allowed, "an open link's reviewer may not");
  await call("link_close", { linkId: a.id });
  await call("link_close", { linkId: b.id });
  assert.ok(!(await call("read_chat_allowed", { endpoint: made })).allowed, "closing the link grants nothing to a chat the bridge made");
  assert.ok((await call("read_chat_allowed", { endpoint: joined })).allowed, "the user's own chat is theirs again");
  assert.ok((await call("read_chat_allowed", { endpoint: P })).allowed, "the requester was never a reviewer");
  console.log("36 read_chat gate: bridge-made reviewers stay refused; a joined chat only while its link is open");
}

// 35. paths that would stay unreviewed for good: a plan review's paths aren't
// tracked, and a path never approved that is gone drops out of the check;
// ChatGPT's memory citations don't reach the requester
{
  const D = { app: "claude", id: "claude-stuck" };
  const R = { app: "openai", id: "gpt-stuck" };
  const key = `claude:${D.id}`;
  const plan = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-plan-"));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-temp-"));
  fs.writeFileSync(path.join(temp, "f.txt"), "x");
  await call("auto_set", { endpoint: D, on: true });
  const answer = async (linkId, decision, note) =>
    call("advise", { endpoint: R, requestId: state().messages.find((m) => m.linkId === linkId && m.kind === "review-request").id, decision, note, ...(decision === "changes_requested" && { blocking: [{ title: "x" }] }) });
  const pl = await call("link_create", { primary: D, advisor: R, request: "plan", plan: true, reqPaths: [{ path: plan, fp: "f", head: null }] });
  assert.ok(!(plan in state().auto[key].paths), "a plan review's paths aren't tracked");
  await answer(pl.id, "changes_requested");
  const pl2 = await call("link_continue", { primary: D, roundOf: pl.id, request: "again", reqPaths: [{ path: plan, fp: "f", head: null }] });
  assert.ok(!(plan in state().auto[key].paths), "nor its next round's");
  await answer(pl2.id, "approved");
  const code = await call("link_create", { primary: D, advisor: R, request: "code", reqPaths: [{ path: temp, fp: "f", head: null }] });
  assert.equal(state().auto[key].paths[temp].approved, null, "a code review's path is tracked");
  await answer(code.id, "changes_requested", "Fix it.\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[x]\n</citation_entries>\n</oai-mem-citation>");
  const result = state().messages.find((m) => m.linkId === code.id && m.kind === "review-result");
  assert.match(result.text, /Fix it\./);
  assert.doesNotMatch(result.text, /oai-mem-citation|citation_entries/, "the citation block is taken out");
  const stopOut = async () => (await runHook("claude", "stop", { session_id: D.id })).out;
  assert.match(JSON.parse(await stopOut()).reason, /agent-review-bridge-temp-\w+/, "still there and unreviewed: named");
  fs.rmSync(temp, { recursive: true, force: true });
  await runHook("claude", "prompt", { session_id: D.id, prompt: "next" }); // the user's next turn
  assert.equal(await stopOut(), "", "never approved and gone: nothing left to review");
  await call("auto_set", { endpoint: D, on: false });
  fs.rmSync(plan, { recursive: true, force: true });
  // a failed review: a retry of its own only in auto mode, and only once
  const failed = { kind: "failed", retry: "L9" };
  assert.match(nextStep(failed), /Tell the user, in their language.*Ask again only if the user wants to \(after the reset time, if one is given\): to ask the same reviewer, use bridge_review\(round_of="L9"\)\./);
  assert.match(nextStep({ ...failed, auto: true }), /Auto mode: if a reset time is given, it's less than an hour away and you're still working then, ask the same reviewer once more yourself with bridge_review\(round_of="L9"\); if that fails too, tell the user and don't retry again\./);
  assert.doesNotMatch(nextStep({ ...failed, auto: true, retried: true }), /Auto mode/, "a failed retry gives no new one");
  assert.doesNotMatch(nextStep({ kind: "failed", auto: true }), /Auto mode/, "not a review: nothing to retry");
  console.log("35 plan paths aren't tracked, a never-approved path that is gone drops out, citations are taken out, a failed review's retry rule");
}

// 37. auto mode from ChatGPT, its hooks: the end-of-turn check stops once per
// set of changes, a turn ChatGPT already continued included; the bridge's own
// deliveries and the check's own words, which ChatGPT runs as prompts, aren't
// the user's; the rules again at session start; and the Claude chat that is
// its reviewer keeps listening between reviews, until auto mode is off
{
  const { execFileSync } = await import("node:child_process");
  const { fingerprint } = await import("../src/git.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-gptauto-"));
  try {
    const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
    g("init", "-q");
    fs.writeFileSync(path.join(work, "a.js"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    const head = g("rev-parse", "HEAD").trim();
    const W = { app: "openai", id: "gpt-auto-37" };
    const R = { app: "claude", id: "claude-reviewer-37" };
    const key = `openai:${W.id}`;
    await call("auto_set", { endpoint: W, on: true, paths: [{ path: work, fp: fingerprint(work).hash, head }] });
    const stop = async (extra = {}) => {
      const r = await runHook("openai", "stop", { session_id: W.id, cwd: work, ...extra });
      return r.out ? JSON.parse(r.out) : null;
    };
    const prompt = (p, turn) => runHook("openai", "prompt", { session_id: W.id, cwd: work, prompt: p, turn_id: turn });
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    const first = await stop({ stop_hook_active: true });
    assert.equal(first?.decision, "block", "a turn ChatGPT already continued is checked too");
    assert.equal(await stop({ stop_hook_active: true }), null, "the same changes: once");
    fs.writeFileSync(path.join(work, "a.js"), "3\n");
    const again = await stop({ stop_hook_active: true });
    assert.equal(again?.decision, "block", "new changes: checked again");
    // ChatGPT goes on with the check's words as a new prompt: not the user's,
    // nor wrapped in other words
    await prompt(again.reason, "c1");
    assert.equal(await stop(), null, "the check's own words don't make it stop the same changes again");
    await prompt(`Continue. ${again.reason}`, "c1b");
    assert.equal(await stop(), null, "nor wrapped in other words");
    // even if such a prompt were taken for the user's (the record cleared), the
    // same changes don't stop the turn ChatGPT goes on with; new changes do
    fs.writeFileSync(path.join(work, "a.js"), "4\n");
    assert.equal((await stop())?.decision, "block");
    fs.rmSync(path.join(dir, "turns", "openai-gpt-auto-37.auto-guard.json"));
    assert.equal(await stop({ stop_hook_active: true }), null, "the turn it went on with isn't stopped again for the same changes");
    fs.writeFileSync(path.join(work, "a.js"), "5\n");
    assert.equal((await stop({ stop_hook_active: true }))?.decision, "block", "new changes in it are");
    // a review result the bridge delivered, run as a prompt: not the user's either
    const r = await call("link_create", { primary: W, advisor: R, request: "check 3", reqPaths: [{ path: work, fp: fingerprint(work).hash, head }] });
    await call("receive", { side: "claude", endpoint: R }); // the reviewer reads it, as a woken session does
    await call("advise", { endpoint: R, requestId: state().messages.find((m) => m.linkId === r.id && m.kind === "review-request").id, decision: "changes_requested", blocking: [{ title: "x" }] });
    const result = await until(() => state().messages.find((m) => m.linkId === r.id && m.kind === "review-result" && m.dispatch?.state === "sent"));
    await prompt(inlineText(result), "c2");
    assert.equal(await stop(), null, "a delivery doesn't make it stop the same changes again");
    await sleep(300);
    assert.equal(state().auto[key].turns, 0, "neither counts as a user turn");
    // the user's own prompts count as turns, but don't make the same changes stop the turn again
    await prompt("go on", "u1");
    await until(() => state().auto[key].turns === 1);
    assert.equal(await stop(), null, "after the user's prompt the same changes don't stop the turn again");
    await prompt("and on", "u2");
    await until(() => state().auto[key].turns === 2);
    assert.equal(await stop(), null, "nor after a second one");
    // a review waiting for someone to join with its code doesn't hold the check back
    const unjoined = await call("link_create", { primary: W, request: "waiting for a code" });
    fs.writeFileSync(path.join(work, "a.js"), "6\n");
    assert.equal((await stop())?.decision, "block", "an unjoined review doesn't count as waiting");
    await call("link_close", { linkId: unjoined.id });
    // the rules again when the chat starts again
    const start = JSON.parse((await runHook("openai", "start", { session_id: W.id, source: "compact" })).out).hookSpecificOutput;
    assert.equal(start.hookEventName, "SessionStart");
    assert.match(start.additionalContext, /Get its approval at the moments that matter, not at every small step/);
    // its Claude reviewer keeps listening between reviews (the review's link is closed)
    await call("auto_set", { endpoint: W, on: true, reviewer: R });
    assert.equal(state().links[r.id].active, false);
    const file = path.join(dir, "listeners", "claude-claude-reviewer-37.json");
    const listener = runHook("claude", "listen", { session_id: R.id }, { killAfter: 9000 });
    await until(() => fs.existsSync(file));
    await sleep(1500);
    assert.ok(fs.existsSync(file), "still listening between reviews");
    await call("auto_set", { endpoint: W, on: false });
    const done = await listener;
    assert.equal(done.code, 0, "auto mode off: it stops listening on its own");
    assert.equal((await runHook("openai", "start", { session_id: W.id, source: "resume" })).out, "", "auto mode off: nothing at session start");
    console.log("37 auto mode from ChatGPT: the turn check once per set of changes (continued turns too, bounded even if its words were taken for the user's), deliveries and the check's own words aren't user prompts, an unjoined review doesn't hold it back, rules at session start, its Claude reviewer listens until auto mode is off");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// 38. auto mode reviewing every turn, Claude working with a ChatGPT reviewer:
// every turn that ends is reviewed on its own (a user turn, a fix turn, a turn
// the app's own notice started), put together later by the broker from what
// the Stop hook wrote down; the Stop check doesn't stop the turn; only a
// review that requests changes wakes the chat, the rest comes with the next
// prompt; a fix turn's review is the next round; the cap stops the loop until
// the user writes; the agent's own review of exactly the turn's end counts,
// a plan review doesn't; the chat keeps listening between reviews
{
  const { execFileSync } = await import("node:child_process");
  const { fingerprint } = await import("../src/git.mjs");
  const { runPosix } = await import("./reviewer-shell.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-every-"));
  // what the command for a turn's own changes, in its request, shows
  const shown = (m) => runPosix(m.text.match(/Show them[^\n]*:\n(?:In bash[^\n]*\n)?```sh\n(.+)\n```/)[1]);
  try {
    const g = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
    g("init", "-q");
    fs.writeFileSync(path.join(work, "a.js"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    const head = g("rev-parse", "HEAD").trim();
    const C = { app: "claude", id: "claude-every-38" };
    const G = { app: "openai", id: "gpt-every-38" };
    const key = `claude:${C.id}`;
    const entry = () => state().auto[key];
    await call("auto_set", { endpoint: C, on: true, everyTurn: true, reviewer: G, paths: [{ path: work, fp: fingerprint(work).hash, head }] });
    let turn = 0;
    const prompt = (p) => runHook("claude", "prompt", { session_id: C.id, cwd: work, prompt: p, prompt_id: `t${++turn}` });
    const stop = (last) => runHook("claude", "stop", { session_id: C.id, cwd: work, prompt_id: `t${turn}`, last_assistant_message: last });
    const reviewOf = (n) => until(() => state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G) && state().links[m.linkId]?.everyTurn)[n], 15000);
    const answer = (m, decision, extra = {}) => call("advise", { endpoint: G, requestId: m.id, decision, ...(decision === "changes_requested" && { blocking: [{ title: "Handle the empty case." }] }), ...extra });
    const toC = (kind) => state().messages.filter((m) => sameTo(m.toEndpoint, C) && m.kind === kind);
    const notesFor = () => state().notes.filter((n) => sameTo(n.to, C) && !n.deliveredAt);
    // a user turn: reviewed on its own, the Stop hook doesn't stop it
    await prompt("Make a.js print 2.");
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    fs.writeFileSync(path.join(work, "new.txt"), "x\n");
    const s1 = await stop("a.js prints 2 now.");
    assert.equal(s1.out, "", "every turn reviewed on its own: the Stop check doesn't stop it");
    const r1 = await reviewOf(0);
    assert.match(r1.text, /^Automatic review of a turn of Claude Code session claude-every-38 \(turn t1\), sent by the bridge/);
    assert.match(r1.text, /User's message:\nMake a\.js print 2\./);
    assert.match(r1.text, /Agent's final message:\na\.js prints 2 now\./);
    assert.match(r1.text, /This turn's own changes, from its start to its end[^\n]*:\n```text\n a\.js \| 2 \+-[\s\S]*New untracked files:\nnew\.txt\n```\nShow them[^\n]*:\n(?:In bash[^\n]*\n)?```sh\ngit -C /);
    assert.doesNotMatch(r1.text, /^[-+][12]$/m, "the changes themselves aren't pasted");
    assert.match(shown(r1), /-1\n\+2/, "its command shows them");
    assert.match(r1.text, /This is auto mode's review of one turn/);
    assert.match(r1.text, /Where the changes are/);
    // the turn's own changes stay what they were at its end
    fs.writeFileSync(path.join(work, "a.js"), "2\n");
    // approved: no wake, one line with the next prompt, and the content recorded
    await answer(r1, "approved");
    assert.equal(toC("review-result").length, 0, "an approval wakes no one");
    assert.ok(notesFor().some((n) => n.kind === "review" && /^Your reviewer approved the turn in review L\d+\.$/.test(n.text)), "it comes as one line");
    assert.equal(entry().paths[work].approved, state().links[r1.linkId].reqPaths[0].fp, "the approval covers what was sent");
    // the chat keeps listening between reviews
    const file = path.join(dir, "listeners", `claude-${C.id}.json`);
    // (it exits as soon as it wakes; the kill is only a safety net, wide for slow machines)
    const listener = runHook("claude", "listen", { session_id: C.id }, { killAfter: 20_000 });
    await until(() => fs.existsSync(file));
    // changes requested: the chat is woken, told its next turn is reviewed on its own
    await prompt("Handle empty input too.");
    fs.writeFileSync(path.join(work, "a.js"), "3\n");
    await stop("Done.");
    const r2 = await reviewOf(1);
    await answer(r2, "changes_requested");
    const woke = await listener;
    assert.equal(woke.code, 2, "a review that requests changes wakes the chat");
    assert.match(woke.err, /The review of your last turn: m\d+[\s\S]*Your next turn is reviewed on its own: don't ask for a review yourself/);
    // the fix turn (started by that wake, not by the user): the next round,
    // with the reviewer's last answer
    const genBefore = entry().generation;
    await prompt("<task-notification>\n<task-id>w1</task-id>\n<status>completed</status>\n</task-notification>");
    fs.writeFileSync(path.join(work, "a.js"), "4\n");
    await stop("Handled the empty case.");
    const r3 = await reviewOf(2);
    assert.equal(entry().generation, genBefore, "a notice isn't the user's prompt");
    assert.match(r3.text, new RegExp(`Round 2 of review ${r2.linkId}: this turn answers your changes requested in ${r2.linkId}`));
    assert.match(r3.text, /Your answer to the previous round[\s\S]*Handle the empty case\./);
    assert.match(r3.text, /User's message:\n\(None: this turn answers your previous review's changes requested\.\)/);
    assert.equal(state().links[r3.linkId].roundOf, r2.linkId);
    // the approval that ends the loop comes with the next prompt, no wake
    await answer(r3, "approved", { nits: [{ title: "Name it better." }] });
    assert.equal(toC("review-result").length, 1, "still only the one wake");
    const ctx = JSON.parse((await prompt("Next: tidy up.")).out).hookSpecificOutput.additionalContext;
    assert.match(ctx, /From your reviewer, about earlier turns[\s\S]*approved the fix[\s\S]*Name it better\./);
    assert.match(ctx, /Auto mode is on, reviewing every turn/);
    assert.doesNotMatch(ctx, /you haven't consulted the reviewer/, "no reminder in every-turn mode");
    // a late answer (the user wrote again meanwhile) is a note, no wake
    fs.writeFileSync(path.join(work, "a.js"), "5\n");
    await stop("Tidied.");
    const r4 = await reviewOf(3);
    const gen = entry().generation;
    await prompt("And one more thing.");
    await until(() => entry().generation === gen + 1); // the broker has the prompt
    await answer(r4, "changes_requested");
    assert.equal(toC("review-result").length, 1, "a late answer wakes no one");
    assert.ok(notesFor().some((n) => n.kind === "review" && /On an earlier turn, before your latest prompt/.test(n.text)));
    // a turn the app's own notice started is reviewed too
    await stop("Answered.");
    await answer(await reviewOf(4), "approved"); // one out at a time: the next goes once it's answered
    await prompt("<task-notification>\n<task-id>build-1</task-id>\n<status>completed</status>\n</task-notification>");
    fs.writeFileSync(path.join(work, "a.js"), "6\n");
    await stop("Fixed the build.");
    const r6 = await reviewOf(5);
    assert.match(r6.text, /User's message:\n\(None: the app or a bridge message started this turn, not the user\.\)/);
    for (const m of state().messages.filter((x) => x.kind === "review-request" && sameTo(x.toEndpoint, G) && !x.answeredAt && state().links[x.linkId]?.active)) await answer(m, "approved");
    // the agent's own code review of exactly the turn's end: no second review;
    // after a plan review the turn is reviewed
    await prompt("Rename it.");
    fs.writeFileSync(path.join(work, "a.js"), "7\n");
    const own = await call("link_create", { primary: C, advisor: G, request: "my own", reqPaths: [{ path: work, fp: fingerprint(work).hash, head }] });
    const before = state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G)).length;
    await stop("Renamed.");
    await until(() => events().some((e) => e.op === "turn_covered"), 15000);
    assert.equal(state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G)).length, before, "covered by the agent's own review");
    await answer(state().messages.find((m) => m.linkId === own.id && m.kind === "review-request"), "approved");
    await prompt("Plan the next part.");
    await call("link_create", { primary: C, advisor: G, request: "a plan", plan: true, reqPaths: [{ path: work, fp: fingerprint(work).hash, head }] });
    fs.writeFileSync(path.join(work, "a.js"), "8\n");
    await stop("Planned and started.");
    const r8 = await reviewOf(6);
    assert.match(r8.text, /User's message:\nPlan the next part\./, "a plan review doesn't count for the code");
    // the cap: rounds in a row without approval stop the loop until the user writes
    process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = "2";
    try {
      await answer(state().messages.find((m) => m.kind === "review-request" && m.linkId !== r8.linkId && !m.answeredAt && sameTo(m.toEndpoint, G) && state().links[m.linkId]?.active) ?? r8, "approved").catch(() => {});
      await answer(r8, "approved").catch(() => {}); // one out at a time: the next turn's goes once it's answered
      await prompt("Try the hard part.");
      fs.writeFileSync(path.join(work, "a.js"), "9\n");
      await stop("Tried.");
      const c1 = await reviewOf(7);
      await answer(c1, "changes_requested");
      await prompt("<task-notification>\n<task-id>w2</task-id>\n</task-notification>");
      fs.writeFileSync(path.join(work, "a.js"), "10\n");
      await stop("Fixed once.");
      const c2 = await reviewOf(8);
      // a turn that ends while c2 is out waits in the queue (one out at a time);
      // the stop that c2's answer brings drops it unreviewed
      await stop("Ended while c2 was out.");
      await until(() => entry().jobs?.length === 1);
      await answer(c2, "changes_requested");
      assert.equal(toC("stop").length, 1, "the cap stops the loop");
      assert.equal(entry().stopped, true);
      await until(() => !entry().jobs?.length);
      assert.ok(events().some((e) => e.op === "turn_not_reviewed" && e.why === "stopped" && e.job), "the runner dropped the waiting turn");
      assert.ok(!state().messages.some((m) => m.kind === "review-request" && /Ended while c2 was out\./.test(m.text)), "unreviewed");
      const n = state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G)).length;
      await stop("Stopped, asking the user.");
      await sleep(1500);
      assert.equal(state().messages.filter((m) => m.kind === "review-request" && sameTo(m.toEndpoint, G)).length, n, "not reviewed while stopped");
      await prompt("Go on, differently.");
      await until(() => entry().stopped === false); // the user's prompt lifts the stop
      // a turn the bridge's wake starts with no prompt hook in between starts
      // where the last one ended: its own changes are still there
      fs.writeFileSync(path.join(work, "a.js"), "11\n");
      await stop("Went on.");
      await answer(await reviewOf(9), "approved");
      fs.writeFileSync(path.join(work, "a.js"), "12\n");
      await stop("Woken, no prompt hook.");
      const woken = await reviewOf(10);
      assert.match(shown(woken), /-11\n\+12/);
      assert.doesNotMatch(shown(woken), /-10\n/, "only this turn's own change");
    } finally {
      delete process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS;
    }
    await call("auto_set", { endpoint: C, on: false });
    console.log("38 every turn, Claude working: turns reviewed on their own (user, fix, app notice), no Stop check, approvals as one line without a wake, a woken fix loop with rounds, late answers and loop ends as notes, the agent's own exact review counts and a plan review doesn't, the cap, listening between reviews");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

done();
