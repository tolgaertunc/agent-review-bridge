// When the other side can't answer, continued from test-failure.mjs.
// Tests 11 to 18; shared set-up and helpers in failure-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
import { failureKit } from "./failure-kit.mjs";

const { port, dir, brokerUrl, sleep, state, fake, until, runHook, reqOf, failedFor, work2, reviewsTo2, notesFor2, end2, everyOn, delivered2, ownerOver, ownerWith, done, CLAUDE, CLAUDE2, GPT, gptPrimary } = failureKit(import.meta.filename);
const { call, PROTOCOL } = await import("../src/broker.mjs");
// this process owns the broker from the start, with a state.json (as the tests before this part left one)
await call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" });
await call("link_close", { endpoint: { app: "claude", id: "probe" } });

// 11. a review Claude takes with bridge_receive (after joining) is covered
// too; a Stop that the auto mode check blocks isn't a finished turn
{
  const { id, joinCode } = await call("link_create", { primary: gptPrimary, request: "Joined review." });
  const J = { app: "claude", id: "claude-fail-join" };
  await call("link_join", { code: joinCode, endpoint: J });
  const m = reqOf(id);
  await call("receive", { side: "claude", endpoint: J });
  assert.ok(state().messages.find((x) => x.id === m.id).wokenAt, "handed over by bridge_receive");
  // auto mode with a change nobody approved: the first Stop is blocked
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-failure-work-"));
  fs.writeFileSync(path.join(work, "a.txt"), "x");
  await call("auto_set", { endpoint: J, on: true, paths: [{ path: work, fp: "not-this", head: null }] });
  const blocked = await runHook("claude", "stop", { session_id: J.id });
  assert.match(blocked.out, /"decision":"block"/, "the auto mode check stops the turn");
  await sleep(700);
  assert.equal(state().endpoints?.["claude:claude-fail-join"]?.lastOkAt, undefined, "a blocked Stop doesn't settle anything");
  await runHook("claude", "stopfail", { session_id: J.id, error: "rate_limit" });
  const n = await until(() => failedFor(m.id)[0]);
  assert.deepEqual(n.toEndpoint, gptPrimary);
  await call("auto_set", { endpoint: J, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("11 a review taken with bridge_receive is covered by StopFailure; a Stop blocked by auto mode doesn't settle it");
}

// 12. auto mode turned on again starts fresh, and a late approval from the
// earlier session leaves the new one's paths alone
{
  const A = { app: "claude", id: "claude-fail-auto" };
  await call("auto_set", { endpoint: A, on: true, reviewer: { app: "openai", id: "old-thread" }, paths: [{ path: "/x", fp: "f1", head: "h1" }] });
  const { id } = await call("link_create", { primary: A, advisor: GPT, request: "Old session.", reqPaths: [{ path: "/x", fp: "f2", head: "h2" }] });
  await call("auto_set", { endpoint: A, on: false });
  await sleep(5);
  const fresh = await call("auto_set", { endpoint: A, on: true });
  assert.equal(fresh.reviewer, null, "a new reviewer chat");
  assert.deepEqual(fresh.paths, {}, "paths as they are now");
  await call("advise", { endpoint: GPT, requestId: reqOf(id).id, decision: "approved" });
  assert.deepEqual(state().auto["claude:claude-fail-auto"].paths, {}, "the old session's approval doesn't land here");
  const kept = await call("auto_set", { endpoint: A, on: true, reviewer: { app: "openai", id: "t2" } });
  assert.deepEqual((await call("auto_set", { endpoint: A, on: true })).reviewer, { app: "openai", id: "t2" }, "turning it on while on keeps the chat");
  assert.equal(kept.since, fresh.since);
  console.log("12 auto mode on again starts fresh; a late approval from before doesn't touch it");
}

// 13. a review that got no answer can be asked again with round_of: same
// reviewer, same round number, with the reviewer's last real findings; the
// notice says how; a retry is continued once only and keeps the plan gate
{
  const { nextStep } = await import("../src/broker.mjs");
  const r1 = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Retry round one.", plan: true, noGate: true });
  await call("advise", { endpoint: GPT, requestId: reqOf(r1.id).id, decision: "changes_requested", blocking: [{ title: "Order the steps." }] });
  const info = await call("round_info", { primary: CLAUDE, roundOf: r1.id });
  assert.equal(info.round, 2);
  assert.match(info.previous.text, /Order the steps\./);
  const r2 = await call("link_continue", { primary: CLAUDE, roundOf: r1.id, request: "Round two." });
  const m2 = await until(() => reqOf(r2.id)?.watch?.clientId && reqOf(r2.id));
  fake({ turns: { [m2.watch.clientId]: { state: "completed", completedAt: 1 } } });
  const n = await until(() => failedFor(m2.id)[0]);
  assert.match(nextStep(state().messages.find((x) => x.id === n.id)), new RegExp(`use bridge_review\\(round_of="${r2.id}"\\)`), "the notice says how to ask again");
  fake({});
  const again = await call("round_info", { primary: CLAUDE, roundOf: r2.id });
  assert.equal(again.retry, true);
  assert.equal(again.round, 2, "a retry keeps its round");
  assert.equal(again.previous.linkId, r1.id, "the last real answer, from round one");
  const r3 = await call("link_continue", { primary: CLAUDE, roundOf: r2.id, request: "Round two, again." });
  assert.equal(r3.round, 2);
  assert.equal(r3.retry, true);
  assert.deepEqual(r3.advisor, GPT, "the same reviewer");
  assert.match(reqOf(r3.id).text, new RegExp(`^Retry of round 2 of review ${r1.id}: the previous attempt \\(${r2.id}\\) got no answer\\.`));
  assert.match(reqOf(r3.id).text, /Check that the open blocking items are fixed/);
  assert.equal(reqOf(r3.id).plan, true);
  assert.equal(state().links[r3.id].noGate, true, "the plan gate stays with the retry");
  await assert.rejects(call("link_continue", { primary: CLAUDE, roundOf: r2.id, request: "twice" }), /already continued/);
  await call("advise", { endpoint: GPT, requestId: reqOf(r3.id).id, decision: "approved" });
  // a retry of a first round has no earlier answer
  const f1 = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Lost first round." });
  const mf = await until(() => reqOf(f1.id)?.watch?.clientId && reqOf(f1.id));
  fake({ turns: { [mf.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "limit" } } } });
  await until(() => failedFor(mf.id)[0]);
  fake({});
  const first = await call("round_info", { primary: CLAUDE, roundOf: f1.id });
  assert.deepEqual([first.round, first.retry, first.previous], [1, true, { none: true }]);
  // at the round cap a retry is still allowed, a further round isn't
  process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = "2";
  try {
    const c1 = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Cap one." });
    await call("advise", { endpoint: GPT, requestId: reqOf(c1.id).id, decision: "changes_requested", blocking: [{ title: "a" }] });
    const c2 = await call("link_continue", { primary: CLAUDE, roundOf: c1.id, request: "Cap two." });
    const mc = await until(() => reqOf(c2.id)?.watch?.clientId && reqOf(c2.id));
    fake({ turns: { [mc.watch.clientId]: { state: "interrupted", completedAt: 1 } } });
    await until(() => failedFor(mc.id)[0]);
    fake({});
    const c3 = await call("link_continue", { primary: CLAUDE, roundOf: c2.id, request: "Cap two, again." });
    assert.equal(c3.round, 2, "a retry at the cap");
    await call("advise", { endpoint: GPT, requestId: reqOf(c3.id).id, decision: "changes_requested", blocking: [{ title: "b" }] });
    await assert.rejects(call("link_continue", { primary: CLAUDE, roundOf: c3.id, request: "Cap three." }), /rounds without approval/);
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS;
  }
  console.log("13 a review that got no answer is asked again with round_of: same reviewer and round, the last real findings, the plan gate kept, once only, allowed at the cap");
}

// 14. in auto mode a review that got no answer may be retried once by the
// agent itself; the retry's own failure gives no new retry
{
  const { nextStep } = await import("../src/broker.mjs");
  const A = { app: "claude", id: "claude-fail-auto" };
  await call("auto_set", { endpoint: A, on: true });
  const fail = async (linkId, turn) => {
    const m = await until(() => reqOf(linkId)?.watch?.clientId && reqOf(linkId));
    fake({ turns: { [m.watch.clientId]: turn } });
    await until(() => failedFor(m.id)[0]);
    fake({});
    const got = (await call("receive", { side: "claude", endpoint: A })).messages.find((x) => x.kind === "failed" && x.linkId === linkId);
    assert.ok(got, "the notice is received with its fields");
    return got;
  };
  const r1 = await call("link_create", { primary: A, advisor: GPT, request: "Auto review." });
  const n1 = await fail(r1.id, { state: "interrupted", completedAt: 1 });
  assert.deepEqual([n1.auto, n1.retried], [true, undefined]);
  assert.match(n1.text, /its turn was interrupted \(someone may have stopped it in the app\)/);
  assert.match(nextStep(n1), new RegExp(`Auto mode: .* once more yourself with bridge_review\\(round_of="${r1.id}"\\); if that fails too, tell the user and don't retry again\\.`));
  const r2 = await call("link_continue", { primary: A, roundOf: r1.id, request: "Auto review, again." });
  assert.equal(state().links[r2.id].retry, true, "the retry is kept on its link");
  assert.doesNotMatch(reqOf(r2.id).text, /Answer each point|open blocking items/);
  const n2 = await fail(r2.id, { state: "failed", completedAt: 1, error: { message: "limit" } });
  assert.deepEqual([n2.auto, n2.retried], [true, true]);
  assert.doesNotMatch(nextStep(n2), /Auto mode/, "a failed retry gives no new one");
  assert.match(nextStep(n2), /Ask again only if the user wants to/);
  await call("auto_set", { endpoint: A, on: false });
  console.log("14 auto mode: a failed review may be retried once by the agent; the retry's failure is told to the user");
}

// 15. a Claude chat working for another waits on the user to approve a tool
// (Notification, permission_prompt): whoever waits on it is told, once per
// wait, with the warning alone on the first line (❗❗❗); nothing for answered, closed or ended work, or a chat working
// for nobody; a notice not yet read is dropped once the answer is in
{
  const { call, nextStep, inlineText } = await import("../src/broker.mjs");
  const C = { app: "claude", id: "claude-approver" };
  const P = { app: "openai", id: "gpt-asks-claude" };
  const waiting = (about) => state().messages.filter((x) => x.kind === "waiting" && x.about === about);
  const prompt = (message = "Claude needs your permission to use Bash") =>
    runHook("claude", "permission", { session_id: C.id, hook_event_name: "Notification", notification_type: "permission_prompt", message });
  const handOver = async (id) => call("receive", { side: "claude", endpoint: C, id });
  const reviewOn = async (request) => {
    const l = await call("link_create", { primary: P, advisor: C, request });
    return { link: l, req: await until(() => state().messages.find((x) => x.linkId === l.id && x.kind === "review-request")) };
  };
  const quiet = async (id, why) => {
    await prompt();
    await sleep(300);
    assert.equal(waiting(id).length, 0, why);
  };
  // a one-off review: the requester is told, with the tool
  const { link: review, req } = await reviewOn("Check the parser.");
  await handOver(req.id);
  const out = await prompt();
  assert.deepEqual([out.code, out.out], [0, ""], "the hook prints nothing");
  const n = await until(() => waiting(req.id)[0]);
  assert.deepEqual(n.toEndpoint, P);
  assert.equal(n.from, "bridge");
  assert.match(n.text, new RegExp(`The Claude Code session ${C.id} is waiting for the user to approve a tool in Claude Desktop or the Claude Code CLI \\(Bash\\)\\. Its answer to ${req.id} comes after that\\.`));
  assert.match(inlineText(n), new RegExp(`The answer to ${req.id} waits for the user's approval`));
  assert.match(nextStep(n), /Tell the user, in their language, that the other chat is waiting for their approval there: put it alone on the first line of your reply, starting with ❗❗❗\./);
  // a notice's own delivery is followed until it's known, and nothing after:
  // no answer is waited for
  await until(() => {
    const x = state().messages.find((y) => y.id === n.id);
    return x.dispatch?.state === "sent" && (!x.watch || x.watch.done);
  });
  assert.equal(failedFor(n.id).length, 0, "no answer-related failure for a notice");
  // a second wait in the same work is told too
  await prompt("Claude needs your permission to use Read");
  assert.match((await until(() => waiting(req.id)[1])).text, /\(Read\)/, "a second wait is told again");
  // a message on the same link: its sender is told too
  const sent = await call("send", { endpoint: P, text: "Also look at the tests." });
  await handOver(sent.id);
  await prompt("Claude needs your permission to use Read");
  assert.match((await until(() => waiting(sent.id)[0])).text, /\(Read\)/);
  // the answer arrives before a Claude requester read the notice: it's dropped
  const Q = { app: "claude", id: "claude-asker" };
  const stale = await call("link_create", { primary: Q, advisor: C, request: "Stale check." });
  const sreq = await until(() => state().messages.find((x) => x.linkId === stale.id && x.kind === "review-request"));
  await handOver(sreq.id);
  await prompt();
  const sn = await until(() => waiting(sreq.id)[0]);
  assert.deepEqual([sn.toEndpoint, sn.readAt], [Q, null], "waiting for the requester to read it");
  await call("advise", { endpoint: C, requestId: sreq.id, decision: "approved" });
  assert.ok(state().messages.find((x) => x.id === sn.id).readAt, "dropped once the answer is in");
  assert.ok(!(await call("receive", { side: "claude", endpoint: Q })).messages.some((x) => x.kind === "waiting"), "not handed to the requester");
  // the same for a message answered with a reply
  const open2 = await call("link_create", { primary: Q, advisor: C, request: "Reply check." });
  const asked = await call("send", { endpoint: Q, text: "Which test covers it?" });
  await handOver(asked.id);
  await prompt();
  const an = await until(() => waiting(asked.id)[0]);
  assert.equal(an.readAt, null);
  await call("send", { endpoint: C, text: "test-link 30.", replyTo: asked.id });
  assert.ok(state().messages.find((x) => x.id === an.id).readAt, "dropped once the reply is in");
  await call("link_close", { linkId: open2.id });
  await call("link_close", { linkId: review.id });
  // nothing for work that is already over, each told nothing before its first prompt
  const { link: r2, req: req2 } = await reviewOn("Second look.");
  await handOver(req2.id);
  await call("advise", { endpoint: C, requestId: req2.id, decision: "approved" });
  await quiet(req2.id, "an answered review");
  const { link: r3 } = await reviewOn("Third look.");
  const msg3 = await call("send", { endpoint: P, text: "One more thing." });
  await handOver(msg3.id);
  await call("link_close", { linkId: r3.id });
  await quiet(msg3.id, "a message on a closed link");
  const { link: r4, req: req4 } = await reviewOn("Fourth look.");
  await handOver(req4.id);
  await runHook("claude", "stop", { session_id: C.id, last_assistant_message: "Done." }); // its turn ended: settled
  await until(() => state().messages.find((x) => x.id === req4.id).settledAt);
  await quiet(req4.id, "a request from a turn that ended");
  for (const l of [r2, r4]) await call("link_close", { linkId: l.id }).catch(() => {});
  // a chat working for nobody: nothing at all
  const total = state().messages.filter((x) => x.kind === "waiting").length;
  await runHook("claude", "permission", { session_id: "claude-alone", hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" });
  await sleep(300);
  assert.equal(state().messages.filter((x) => x.kind === "waiting").length, total);
  console.log("15 a tool approval waiting: told once per wait, ❗❗❗ first (review, message), dropped once answered; not for answered, closed or ended work, or an idle chat");
}

// 16. a ChatGPT reviewer asked to run a command outside its sandbox and has no
// result yet: whoever waits hears it may be waiting on an approval, once per
// such request. Read
// from the thread's rollout, which records the request but never the decision.
{
  const { call, nextStep, inlineText } = await import("../src/broker.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-codexhome-"));
  process.env.CODEX_HOME = home;
  const R = { app: "claude", id: "claude-waits-on-gpt" };
  let seq = 0;
  // a UUIDv7-shaped thread id made now, as ChatGPT's are
  const newThread = () => {
    const hex = Date.now().toString(16).padStart(12, "0");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${String(++seq).padStart(12, "0")}`;
  };
  const fileOf = (id) => {
    const d = new Date(parseInt(id.replace(/-/g, "").slice(0, 12), 16));
    const p = (n) => String(n).padStart(2, "0");
    const folder = path.join(home, "sessions", String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
    fs.mkdirSync(folder, { recursive: true });
    return path.join(folder, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  };
  const write = (id, records, tail = "") => fs.writeFileSync(fileOf(id), records.map((r) => JSON.stringify(r)).join("\n") + "\n" + tail);
  const stamp = (at) => new Date(at).toISOString();
  const custom = (callId, at) => ({ timestamp: stamp(at), type: "response_item", payload: { type: "custom_tool_call", call_id: callId, name: "exec", input: 'text(await tools.exec_command({cmd:"git diff",sandbox_permissions:"require_escalated",justification:"May I run git diff outside the sandbox?"}))' } });
  const fn = (callId, at) => ({ timestamp: stamp(at), type: "response_item", payload: { type: "function_call", call_id: callId, name: "shell", arguments: JSON.stringify({ command: ["git", "diff"], sandbox_permissions: "require_escalated", justification: "Run the diff, please." }) } });
  const output = (callId, at) => ({ timestamp: stamp(at), type: "response_item", payload: { type: "custom_tool_call_output", call_id: callId, output: [{ type: "input_text", text: "Script completed\nWall time 1.0 seconds\nOutput:" }, { type: "input_text", text: "ok" }] } });
  const plain = (at) => ({ timestamp: stamp(at), type: "response_item", payload: { type: "custom_tool_call", call_id: `plain-${at}`, name: "exec", input: "text(await tools.exec_command({cmd:\"ls\"}))" } });
  const turns = {};
  const waiting = (about) => state().messages.filter((x) => x.kind === "waiting" && x.about === about);
  const review = async (request, running = true) => {
    const thread = newThread();
    const link = await call("link_create", { primary: R, advisor: { app: "openai", id: thread }, request });
    const m = await until(() => {
      const x = state().messages.find((y) => y.linkId === link.id && y.kind === "review-request");
      return x?.watch?.clientId && x;
    });
    if (running) turns[m.watch.clientId] = { state: "inProgress" };
    fake({ turns });
    return { thread, link, m };
  };
  const quiet = async (id, why) => {
    await sleep(400);
    assert.equal(waiting(id).length, 0, why);
  };
  // unanswered for longer than the threshold: told once, as a possibility
  const a = await review("Check A.");
  write(a.thread, [plain(Date.now()), custom("call-a", Date.now())]);
  const n = await until(() => waiting(a.m.id)[0]);
  assert.deepEqual(n.toEndpoint, R);
  assert.equal(n.maybe, true);
  assert.match(n.text, new RegExp(`The ChatGPT chat ${a.thread} asked to run a command outside its sandbox more than a minute ago and has no result yet \\(May I run git diff outside the sandbox\\?\\): it may be waiting for the user's approval in ChatGPT Desktop, or the command may still be running\\.`));
  assert.match(inlineText(n), new RegExp(`The answer to ${a.m.id} may wait for the user's approval`));
  assert.match(nextStep(n), /may be waiting for their approval in ChatGPT Desktop, and to check it: put it alone on the first line of your reply, starting with ❗❗❗\./);
  assert.doesNotMatch(nextStep(n), /the answer arrives once it's approved/, "nothing firmer than 'may'");
  await sleep(400);
  assert.equal(waiting(a.m.id).length, 1, "told once for that request");
  // a later request to run something outside the sandbox: told again
  write(a.thread, [plain(Date.now()), custom("call-a", Date.now()), output("call-a", Date.now()), custom("call-a2", Date.now())]);
  await until(() => waiting(a.m.id)[1]);
  await sleep(400);
  assert.equal(waiting(a.m.id).length, 2, "and once for the second");
  // the second gets its result while the first is still open: the first isn't told again
  write(a.thread, [plain(Date.now()), custom("call-a", Date.now()), output("call-a", Date.now()), custom("call-a2", Date.now()), custom("call-a3", Date.now())]);
  await until(() => waiting(a.m.id)[2]);
  write(a.thread, [plain(Date.now()), custom("call-a", Date.now()), output("call-a", Date.now()), custom("call-a2", Date.now()), custom("call-a3", Date.now()), output("call-a3", Date.now())]);
  await sleep(800);
  assert.equal(waiting(a.m.id).length, 3, "an earlier one still open isn't told again");
  // answered: nothing
  const b = await review("Check B.");
  write(b.thread, [custom("call-b", Date.now()), output("call-b", Date.now())]);
  await quiet(b.m.id, "an answered request");
  // asked just now (younger than the threshold; with the watch scaled down for
  // tests, a stamp in the future stands for "just now"): nothing yet
  const c = await review("Check C.");
  write(c.thread, [custom("call-c", Date.now() + 60_000)]);
  await quiet(c.m.id, "not a minute old");
  // asked before this request was sent: not this turn's
  const d = await review("Check D.");
  write(d.thread, [custom("call-d", d.m.watch.since - 5_000)]);
  await quiet(d.m.id, "from before the request");
  // the last line not fully written yet: nothing decided on it
  const e = await review("Check E.");
  write(e.thread, [custom("call-e", Date.now())], '{"timestamp":"2026-01-01T00:00:00.000Z","type":"response_item","payload":{"type":"custom_tool_c');
  await quiet(e.m.id, "a line still being written");
  // the other call shape, while the turn can't be read (unknown)
  const f = await review("Check F.", false);
  write(f.thread, [fn("call-f", Date.now())]);
  assert.match((await until(() => waiting(f.m.id)[0])).text, /\(Run the diff, please\.\)/);
  // a rollout over 512 KB: only its end is read
  const g = await review("Check G.");
  const padded = (k) => ({ ...plain(Date.now() - 1000), pad: "p".repeat(1_000), k });
  write(g.thread, [...Array.from({ length: 700 }, (_, k) => padded(k)), custom("call-g", Date.now())]);
  assert.ok(fs.statSync(fileOf(g.thread)).size > 512 * 1024);
  await until(() => waiting(g.m.id)[0]);
  // one asked before more than 512 KB of later records: past the end that's read
  const g2 = await review("Check G2.");
  write(g2.thread, [custom("call-g2", Date.now()), ...Array.from({ length: 700 }, (_, k) => padded(k))]);
  await quiet(g2.m.id, "only the end of the rollout is read");
  // the word in a command or in text isn't the parameter
  const k = await review("Check K.");
  write(k.thread, [{ timestamp: stamp(Date.now()), type: "response_item", payload: { type: "custom_tool_call", call_id: "call-k", name: "exec", input: 'text(await tools.exec_command({cmd:"grep -rn require_escalated src"}))' } }]);
  await quiet(k.m.id, "a grep for the word");
  // no rollout at all: nothing, and no error
  const h = await review("Check H.");
  await quiet(h.m.id, "no rollout");
  // a rollout that shows up only after the first checks: still found
  const h2 = await review("Check H2.");
  await sleep(400);
  write(h2.thread, [custom("call-h2", Date.now())]);
  await until(() => waiting(h2.m.id)[0]);
  // a long command hands back an interim output and goes on in the background;
  // a later wait / write_stdin reports on it. Not its result until one of those
  // reports isn't another interim output.
  const rec = (type, extra) => ({ timestamp: stamp(Date.now()), type: "response_item", payload: { type, ...extra } });
  const yielded = (callId, cell) => rec("custom_tool_call_output", { call_id: callId, output: [{ type: "input_text", text: `Script running with cell ID ${cell}\nWall time 31.0 seconds\nOutput:` }] });
  const waitOn = (callId, cell) => rec("function_call", { call_id: callId, name: "wait", arguments: JSON.stringify({ cell_id: cell, yield_time_ms: 30000 }) });
  const shell = (callId) => rec("function_call", { call_id: callId, name: "exec_command", arguments: JSON.stringify({ cmd: "npm test", sandbox_permissions: "require_escalated", justification: "Run the tests?" }) });
  const proc = (callId, how) => rec("function_call_output", { call_id: callId, output: `Chunk ID: 1a2b\nWall time: 30.0 seconds\n${how}\nOriginal token count: 3\nOutput:\n` });
  const stdin = (callId, session) => rec("function_call", { call_id: callId, name: "write_stdin", arguments: JSON.stringify({ session_id: session, chars: "" }) });
  // exec: yielded, and the wait on its cell has no result yet: told
  const y1 = await review("Check Y1.");
  write(y1.thread, [custom("call-y1", Date.now()), yielded("call-y1", "g6:11"), waitOn("wait-y1", "g6:11")]);
  await until(() => waiting(y1.m.id)[0]);
  // exec: yielded, then the wait on it completed: nothing
  const y2 = await review("Check Y2.");
  write(y2.thread, [custom("call-y2", Date.now()), yielded("call-y2", "g7:2"), waitOn("wait-y2", "g7:2"), rec("function_call_output", { call_id: "wait-y2", output: [{ type: "input_text", text: "Script completed\nWall time 2.0 seconds\nOutput:" }] })]);
  await quiet(y2.m.id, "a yielded cell whose wait completed");
  // exec_command: still running after a write_stdin: told
  const y3 = await review("Check Y3.");
  write(y3.thread, [shell("call-y3"), proc("call-y3", "Process running with session ID 7"), stdin("stdin-y3", 7), proc("stdin-y3", "Process running with session ID 7")]);
  assert.match((await until(() => waiting(y3.m.id)[0])).text, /\(Run the tests\?\)/);
  // exec_command: exited after a write_stdin: nothing
  const y4 = await review("Check Y4.");
  write(y4.thread, [shell("call-y4"), proc("call-y4", "Process running with session ID 8"), stdin("stdin-y4", 8), proc("stdin-y4", "Process exited with code 0")]);
  await quiet(y4.m.id, "a session that exited");
  // notify() adds outputs to an exec call while it runs: they don't end it,
  // before or after a yield
  const note = (callId, text) => rec("custom_tool_call_output", { call_id: callId, output: text });
  const y5 = await review("Check Y5.");
  write(y5.thread, [custom("call-y5", Date.now()), note("call-y5", "Checking"), yielded("call-y5", "g8:1"), waitOn("wait-y5", "g8:1")]);
  await until(() => waiting(y5.m.id)[0]);
  const y6 = await review("Check Y6.");
  write(y6.thread, [custom("call-y6", Date.now()), yielded("call-y6", "g9:1"), note("call-y6", "Halfway"), waitOn("wait-y6", "g9:1")]);
  await until(() => waiting(y6.m.id)[0]);
  // notify(), then the result: nothing
  const y7 = await review("Check Y7.");
  write(y7.thread, [custom("call-y7", Date.now()), note("call-y7", "Checking"), output("call-y7", Date.now())]);
  await quiet(y7.m.id, "notify, then completed");
  // an exec that reports on a running session calls notify() first, then
  // finishes: the request ends with it
  const reportExec = (callId, session) => rec("custom_tool_call", { call_id: callId, name: "exec", input: `notify("Checking tests"); text(await tools.write_stdin({session_id:${session},chars:""}))` });
  const y10 = await review("Check Y10.");
  write(y10.thread, [shell("call-y10"), proc("call-y10", "Process running with session ID 9"), reportExec("rep-y10", 9), note("rep-y10", "Checking tests"), output("rep-y10", Date.now())]);
  await quiet(y10.m.id, "a report that notified, then finished");
  // a finished command whose own output prints a running line: finished
  const y8 = await review("Check Y8.");
  write(y8.thread, [custom("call-y8", Date.now()), rec("custom_tool_call_output", { call_id: "call-y8", output: "Script completed\nWall time 1.0 seconds\nOutput:\nScript running with cell ID example" })]);
  await quiet(y8.m.id, "the running line is in the command's output");
  const y9 = await review("Check Y9.");
  write(y9.thread, [shell("call-y9"), rec("function_call_output", { call_id: "call-y9", output: "Chunk ID: 1a2b\nWall time: 1.0 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\nProcess running with session ID 7\n" })]);
  await quiet(y9.m.id, "the running line is in the process's output");
  // a message to a ChatGPT chat: its sender is told
  const i = await review("Check I.", false);
  write(i.thread, []);
  const sent = await call("send", { endpoint: R, text: "Also check the README.", linkId: i.link.id });
  const sm = await until(() => {
    const x = state().messages.find((y) => y.id === sent.id);
    return x?.watch?.clientId && x;
  });
  turns[sm.watch.clientId] = { state: "inProgress" };
  fake({ turns });
  write(i.thread, [custom("call-i", Date.now())]);
  assert.deepEqual((await until(() => waiting(sent.id)[0])).toEndpoint, R);
  // the turn can't be read at all (the read fails): still checked
  const j = await review("Check J.", false);
  write(j.thread, [custom("call-j", Date.now())]);
  fake({ turns, hang: true });
  await until(() => waiting(j.m.id)[0], 8000);
  fake({ turns });
  for (const l of [a, b, c, d, e, f, g, g2, h, h2, i, j, k, y1, y2, y3, y4, y5, y6, y7, y8, y9, y10]) await call("link_close", { linkId: l.link.id }).catch(() => {});
  fake({});
  delete process.env.CODEX_HOME;
  fs.rmSync(home, { recursive: true, force: true });
  console.log("16 a ChatGPT reviewer with an unanswered sandbox escalation: told once per request as a possibility (both call shapes, turn unknown or unreadable, only the end of a large rollout, a rollout that shows up late, a yielded command still running, notify() outputs before or after a yield); nothing when answered (also through a later wait or write_stdin, one that notified first, or with a running line in the command's own output), too new, from before, half written, without a rollout, or for the word in a command");
}

// 17. auto mode from ChatGPT: the bridge can't make a Claude chat, so the
// first review is joined by one, which then stays the reviewer: only for that
// review, in the same auto session, while there is none. Between reviews it
// still listens, and doesn't read the user's other chats, in either direction.
{
  const { reviewerOf, standingReviewer } = await import("../src/auto.mjs");
  const W = { app: "openai", id: "gpt-auto-worker" };
  const R = { app: "claude", id: "claude-auto-reviewer" };
  const other = { app: "claude", id: "claude-other-reviewer" };
  // state from before: a ChatGPT thread id reads as that chat
  assert.deepEqual(reviewerOf({ thread: "t-old" }), { app: "openai", id: "t-old" });
  assert.ok(standingReviewer({ auto: { "claude:x": { on: true, thread: "t-old" } } }, { app: "openai", id: "t-old" }));
  assert.ok(!standingReviewer({ auto: { "claude:x": { on: false, thread: "t-old" } } }, { app: "openai", id: "t-old" }), "only while auto mode is on");
  // an owner that loads such state moves it to `reviewer` (a broker of its own, on its own data)
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-oldstate-"));
  try {
    const legacy = { seq: 0, messages: [], links: {}, linkSeq: 0, notes: [], endpoints: {}, auto: { "claude:c-old": { on: true, since: 1, paths: {}, turns: 0, thread: "t-old" } } };
    fs.writeFileSync(path.join(old, "state.json"), JSON.stringify(legacy));
    const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
    const script = `const b = await import(${JSON.stringify(brokerUrl)}); const st = await b.call("status", { endpoint: { app: "claude", id: "c-old" } }); console.log(JSON.stringify(st.auto)); process.exit(0);`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: old, AGENT_REVIEW_BRIDGE_PORT: port(2) }, encoding: "utf8" });
    const migrated = JSON.parse(out.trim().split("\n").at(-1));
    assert.deepEqual(migrated.reviewer, { app: "openai", id: "t-old" }, "the old thread is the reviewer");
    assert.ok(!("thread" in migrated), "and the old field is gone");
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
  await call("auto_set", { endpoint: W, on: true });
  // a join that isn't auto mode's own review doesn't bind anything
  const plain = await call("link_create", { primary: W, request: "A join of its own." });
  assert.equal((await call("link_join", { code: plain.joinCode, endpoint: other })).autoReviewer, undefined);
  assert.equal(state().auto["openai:gpt-auto-worker"].reviewer, null);
  // auto mode's first review, asked twice before anyone joined: the chat
  // that joins becomes the reviewer, and the earlier try's code goes (the
  // asking chat itself can't; a chat in the same app can: 17b)
  const earlier = await call("link_create", { primary: W, request: "Auto's first review, first try.", autoReviewer: true });
  const first = await call("link_create", { primary: W, request: "Auto's first review.", autoReviewer: true });
  await assert.rejects(call("link_join", { code: first.joinCode, endpoint: W }), /a chat can't review itself/);
  assert.ok(state().links[first.id].joinCode, "the code stays valid");
  assert.equal((await call("link_join", { code: first.joinCode, endpoint: R })).autoReviewer, true);
  assert.deepEqual(state().auto["openai:gpt-auto-worker"].reviewer, R);
  assert.equal(state().links[earlier.id].active, false, "the earlier try's code goes");
  assert.equal(state().links[earlier.id].request, undefined, "with its unsent request");
  await assert.rejects(call("link_join", { code: earlier.joinCode, endpoint: other }), /no open link with that join code/);
  // a second one doesn't replace it
  const second = await call("link_create", { primary: W, request: "Another first?", autoReviewer: true });
  assert.equal((await call("link_join", { code: second.joinCode, endpoint: other })).autoReviewer, undefined);
  assert.deepEqual(state().auto["openai:gpt-auto-worker"].reviewer, R, "auto mode keeps its reviewer");
  // between reviews: refused other chats, in both directions
  await call("advise", { endpoint: R, requestId: reqOf(first.id).id, decision: "approved" });
  assert.equal(state().links[first.id].active, false, "the review's link is closed");
  assert.equal((await call("read_chat_allowed", { endpoint: R })).allowed, false, "a Claude chat reviewing a ChatGPT chat's auto mode");
  const C = { app: "claude", id: "claude-auto-worker" };
  const T = { app: "openai", id: "gpt-named-reviewer" };
  await call("auto_set", { endpoint: C, on: true, reviewer: T });
  assert.equal((await call("read_chat_allowed", { endpoint: T })).allowed, false, "a ChatGPT chat named as a Claude chat's reviewer");
  await call("auto_set", { endpoint: C, on: false });
  assert.equal((await call("read_chat_allowed", { endpoint: T })).allowed, true, "allowed again once that auto mode is off");
  // a reviewer that stops its reviews is no longer auto mode's: its next review asks for a new one
  assert.deepEqual((await call("link_close", { endpoint: R })).released, ["openai:gpt-auto-worker"]);
  assert.equal(state().auto["openai:gpt-auto-worker"].reviewer, null);
  assert.equal((await call("read_chat_allowed", { endpoint: R })).allowed, true);
  await call("auto_set", { endpoint: W, on: true, reviewer: R }); // as it was, for what follows
  // a review from an earlier auto session doesn't bind the new one
  const late = await call("link_create", { primary: W, request: "Before off and on.", autoReviewer: true });
  await call("auto_set", { endpoint: W, on: false });
  assert.equal((await call("read_chat_allowed", { endpoint: R })).allowed, true, "no longer a reviewer once auto mode is off");
  await sleep(5);
  await call("auto_set", { endpoint: W, on: true });
  await assert.rejects(call("link_join", { code: late.joinCode, endpoint: R }), /no open link with that join code/, "an earlier session's code is closed");
  assert.ok(state().notes.some((n) => n.to.id === W.id && new RegExp(`Review ${late.id} was waiting for a chat to join with its code; it was closed`).test(n.text)), "the chat that asked is told");
  assert.equal(state().links[late.id].request, undefined, "with its unsent request");
  assert.equal(state().auto["openai:gpt-auto-worker"].reviewer, null, "a fresh start has no reviewer yet");
  // without auto mode on: never marked
  await call("auto_set", { endpoint: W, on: false });
  const noAuto = await call("link_create", { primary: W, request: "No auto mode.", autoReviewer: true });
  assert.equal(state().links[noAuto.id].autoReviewer, undefined);
  for (const id of [second.id, late.id, noAuto.id, plain.id]) await call("link_close", { linkId: id });
  console.log("17 auto mode from ChatGPT: the Claude chat that joins its first review stays its reviewer (not another join, a second one or an earlier session's); not the asking chat itself, an earlier try's code goes; a standing reviewer reads no other chats, in either direction, until it unlinks or auto mode is off");
}

// 17b. auto mode's reviewer in the same app: a chat that joins with auto
// mode's code becomes the reviewer whichever app it is in, from either side,
// and the pairing then carries messages between the two in both directions
{
  for (const [W, R] of [
    [{ app: "openai", id: "gpt-same-worker" }, { app: "openai", id: "gpt-same-reviewer" }],
    [{ app: "claude", id: "claude-same-worker" }, { app: "claude", id: "claude-same-reviewer" }],
  ]) {
    await call("auto_set", { endpoint: W, on: true, joinReviewer: W.app === "claude" });
    const first = await call("link_create", { primary: W, request: "Auto's first review, same app.", autoReviewer: true });
    assert.equal((await call("link_join", { code: first.joinCode, endpoint: R })).autoReviewer, true, `${W.app} → ${R.app}`);
    assert.deepEqual(state().auto[`${W.app}:${W.id}`].reviewer, R);
    await call("advise", { endpoint: R, requestId: reqOf(first.id).id, decision: "approved" });
    assert.equal((await call("read_chat_allowed", { endpoint: R })).allowed, false, "a standing reviewer in the same app reads no other chats either");
    // no review open: a message goes through the pairing, both ways
    assert.deepEqual(await call("send_target", { endpoint: W }), { to: R, linkId: null });
    const ask = await call("send", { endpoint: W, text: "Why the trim?", channel: true });
    assert.equal(ask.linkId, null);
    const asked = state().messages.find((m) => m.id === ask.id);
    assert.equal(asked.channel, true);
    assert.match((await import("../src/broker.mjs")).inlineText(asked), /^[A-Z]+: Message m\d+ \(auto mode\)\n/);
    const reply = await call("send", { endpoint: R, text: "Tabs broke the parser.", replyTo: ask.id });
    assert.deepEqual(reply.to, W);
    // the reviewer changes between the check and the send: nothing goes, to
    // the checked chat or to the new one
    const checked = (await call("send_target", { endpoint: W })).to;
    const B = { app: W.app, id: `${W.id}-new-reviewer` };
    await call("auto_set", { endpoint: W, on: true, reviewer: B });
    const count = state().messages.length;
    await assert.rejects(call("send", { endpoint: W, text: "Still you?", channel: true, to: checked }), /auto mode's pairing changed while this message was being sent, so nothing was sent; try again/);
    assert.equal(state().messages.length, count, "nothing posted");
    assert.deepEqual((await call("send", { endpoint: W, text: "Hello new reviewer.", channel: true, to: B })).to, B, "checked again, it goes");
    await call("auto_set", { endpoint: W, on: false });
  }
  console.log("17b auto mode's reviewer in the same app (ChatGPT → ChatGPT, Claude → Claude): it joins with the code and stays the reviewer; the pairing carries messages both ways, only to the chat checked before sending");
}

// 18. auto mode reviewing every turn, what can go wrong: at ChatGPT's usage
// limit a turn's review waits and goes once the limit opens, without another
// turn; a review whose turn fails is told as a note, not a wake; a review that
// can't be put together, or takes too long, is told once; a Claude reviewer
// that doesn't listen is told about once, as a note
{
  const C = { app: "claude", id: "claude-every-fail" };
  const G = { app: "openai", id: "gpt-every-fail" };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-every-fail-"));
  fs.writeFileSync(path.join(work, "f.txt"), "x");
  await call("auto_set", { endpoint: C, on: true, everyTurn: true, reviewer: G, paths: [{ path: work, fp: null, head: null }] });
  const notesFor = (who = C) => state().notes.filter((n) => n.to.id === who.id && !n.deliveredAt);
  const reviewsTo = (to) => state().messages.filter((m) => m.kind === "review-request" && m.toEndpoint.id === to.id && state().links[m.linkId]?.everyTurn);
  const end = (who, last) => runHook(who.app, "stop", { session_id: who.id, cwd: work, last_assistant_message: last });
  // at the limit: held back with one note, then sent once it opens
  fake({ limits: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 2 } } } });
  await end(C, "One.");
  await until(() => notesFor().some((n) => /The reviews of your turns wait: ChatGPT's usage limit is reached until/.test(n.text)));
  assert.equal(reviewsTo(G).length, 0, "held back at the limit");
  fake({});
  const sent = await until(() => reviewsTo(G)[0], 8000);
  assert.match(sent.text, /Agent's final message:\nOne\./);
  assert.match(sent.text, /This turn's own changes: not available/, "outside git there is no snapshot");
  // its turn fails because the reviewer is unavailable (a usage limit): a
  // note, no wake, and the same turn's review goes again once it can, as often
  // as it takes, keeping its round; a failure of another kind is tried three
  // times at most
  const failTurn = (m, { limited = false, ended = false } = {}) =>
    fake({
      turns: { [m.watch.clientId]: ended ? { state: "completed", completedAt: 1 } : { state: "failed", completedAt: 1, error: { message: "usage limit" } } },
      ...(limited && { limits: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 2 } } } }),
    });
  const tryN = (n) => until(() => reviewsTo(G)[n]?.watch?.clientId && reviewsTo(G)[n], 10000);
  const m = await tryN(0);
  failTurn(m, { limited: true });
  await until(() => notesFor().some((n) => /can't answer .*usage limit[\s\S]*it is sent again once the reviewer can answer/.test(n.text)));
  assert.equal(state().messages.filter((x) => x.toEndpoint.id === C.id && x.kind === "failed").length, 0, "no failure wake");
  await sleep(500);
  assert.equal(reviewsTo(G).length, 1, "it waits for the limit");
  fake({});
  const again = await tryN(1);
  assert.doesNotMatch(again.text, /Answer each point|open blocking items/);
  assert.match(again.text, new RegExp(`Retry of round 1 of review ${m.linkId}: the previous attempt \\(${m.linkId}\\) got no answer`));
  assert.match(again.text, /Agent's final message:\nOne\./, "the same turn");
  // more than three unavailable tries: still sent again
  for (const n of [1, 2, 3]) failTurn(await tryN(n));
  const fifth = await tryN(4);
  assert.equal(state().links[fifth.linkId].round, 1, "the same round");
  assert.ok(!notesFor().some((n) => /it isn't sent again/.test(n.text)), "not given up");
  // failures of another kind (its turn ended without an answer): three tries
  failTurn(fifth, { ended: true });
  failTurn(await tryN(5), { ended: true });
  failTurn(await tryN(6), { ended: true });
  await until(() => notesFor().some((n) => /ended without an answer[\s\S]*it isn't sent again; later turns are reviewed as usual/.test(n.text)));
  await sleep(500);
  assert.equal(reviewsTo(G).length, 7, "four unavailable tries, then three of another kind");
  fake({});
  // a reviewer that stays unavailable is left after a while, told once, with how to get another
  process.env.AGENT_REVIEW_BRIDGE_TEST_TURN_WAITS = "2";
  try {
    const C6 = { app: "claude", id: "claude-every-gone" };
    const G6 = { app: "openai", id: "gpt-every-gone" };
    await call("auto_set", { endpoint: C6, on: true, everyTurn: true, reviewer: G6, paths: [{ path: work, fp: null, head: null }] });
    await end(C6, "Gone?");
    for (const n of [0, 1, 2]) failTurn(await until(() => reviewsTo(G6)[n]?.watch?.clientId && reviewsTo(G6)[n], 10000));
    await until(() => notesFor(C6).some((x) => /unavailable for too long, so it is set aside and kept: it goes once the reviewer answers again, or once auto mode has another \(bridge_auto with new_reviewer/.test(x.text)));
    await sleep(500);
    assert.equal(reviewsTo(G6).length, 3, "no more tries once the waits run out");
    assert.equal(notesFor(C6).filter((x) => /it is sent again/.test(x.text)).length, 1, "one note while it was sent again, not one per try");
    assert.equal(state().auto[`claude:${C6.id}`].parked.length, 1, "the turn is kept");
    assert.equal(state().auto[`claude:${C6.id}`].jobs.length, 0, "out of the way of later turns");
    fake({});
    // another reviewer: the turn kept aside is reviewed after all
    const G7 = { app: "openai", id: "gpt-every-replacement" };
    await call("auto_set", { endpoint: C6, on: true, reviewer: G7 });
    const late = await until(() => reviewsTo(G7)[0], 10000);
    assert.match(late.text, /Agent's final message:\nGone\?/, "the same turn, reviewed after all");
    assert.equal(state().auto[`claude:${C6.id}`].parked.length, 0);
    await call("auto_set", { endpoint: C6, on: false });
    // an answer from a reviewer auto mode no longer has doesn't bring back
    // what was set aside for the current one; the current one's answer does
    const C7 = { app: "claude", id: "claude-every-parked" };
    const [old1, cur] = [{ app: "openai", id: "gpt-every-old" }, { app: "openai", id: "gpt-every-cur" }];
    await call("auto_set", { endpoint: C7, on: true, everyTurn: true, reviewer: old1, paths: [{ path: work, fp: null, head: null }] });
    await end(C7, "To the old one.");
    const toOld = await until(() => reviewsTo(old1)[0], 10000);
    await call("auto_set", { endpoint: C7, on: true, reviewer: cur });
    await end(C7, "To the current one.");
    for (const n of [0, 1, 2]) failTurn(await until(() => reviewsTo(cur)[n]?.watch?.clientId && reviewsTo(cur)[n], 10000));
    await until(() => state().auto[`claude:${C7.id}`].parked?.length === 1);
    fake({});
    await call("advise", { endpoint: old1, requestId: toOld.id, decision: "approved" });
    await sleep(300);
    assert.equal(state().auto[`claude:${C7.id}`].parked.length, 1, "the old reviewer's answer changes nothing here");
    await end(C7, "Another turn.");
    const next = await until(() => reviewsTo(cur).find((x) => /Another turn\./.test(x.text)), 10000);
    await call("advise", { endpoint: cur, requestId: next.id, decision: "approved" });
    await until(() => reviewsTo(cur).filter((x) => /To the current one\./.test(x.text)).length === 4, 10000);
    assert.equal(state().auto[`claude:${C7.id}`].parked.length, 0, "the current reviewer answering brings it back");
    await call("auto_set", { endpoint: C7, on: false });
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_TURN_WAITS;
  }
  // the Stop hook cut off right after it wrote the turn: the review still goes
  process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_CUT = "1";
  try {
    await end(C, "Cut short.");
    const cut = await until(() => reviewsTo(G).find((x) => /Agent's final message:\nCut short\./.test(x.text)), 10000);
    assert.match(cut.text, /This turn's own changes: not available/);
    await call("advise", { endpoint: G, requestId: cut.id, decision: "approved" }); // the next can go
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_CUT;
  }
  // it can't be put together: the turn still goes, without its changes, and
  // leaves the queue; nothing in it is cut
  process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB = "fail";
  try {
    await end(C, "Two.");
    const two = await until(() => reviewsTo(G).find((x) => /Agent's final message:\nTwo\./.test(x.text)), 8000);
    assert.match(two.text, /This turn's own changes: not available \(the bridge couldn't put them together: a test failure\)\./);
    assert.match(two.text, new RegExp(`Where the changes are: the bridge couldn't list them[^\\n]*\\n- ${work.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.equal(state().links[two.linkId].reqPaths, undefined, "its approval approves no content");
    await until(() => !state().auto[`claude:${C.id}`].jobs.length);
    await call("advise", { endpoint: G, requestId: two.id, decision: "approved" });
    // or takes too long
    process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB = "slow";
    process.env.AGENT_REVIEW_BRIDGE_TEST_JOB_BUDGET = "300";
    await end(C, "Three.");
    const three = await until(() => reviewsTo(G).find((x) => /Agent's final message:\nThree\./.test(x.text)), 8000);
    assert.match(three.text, /not available \(the bridge couldn't put them together: putting it together took longer than 1 s\)/);
    await call("advise", { endpoint: G, requestId: three.id, decision: "approved" });
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB;
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_JOB_BUDGET;
  }
  await call("auto_set", { endpoint: C, on: false });
  // a Claude reviewer that doesn't listen: told once, as a note
  const W = { app: "openai", id: "gpt-every-worker" };
  const R = { app: "claude", id: "claude-every-silent" };
  await call("auto_set", { endpoint: W, on: true, everyTurn: true, reviewer: R, paths: [{ path: work, fp: null, head: null }] });
  await end(W, "Four.");
  await until(() => reviewsTo(R)[0], 8000);
  await until(() => notesFor(W).some((n) => /isn't listening right now: the reviews of your turns wait for it/.test(n.text)));
  assert.equal(notesFor(W).filter((n) => /isn't listening/.test(n.text)).length, 1, "once");
  await call("auto_set", { endpoint: W, on: false });
  // while a turn's review is being put together: switching to key moments
  // sends nothing; another reviewer gets it instead
  const { fingerprint } = await import("../src/git.mjs");
  const C2 = { app: "claude", id: "claude-every-race" };
  const [G2, G3] = [{ app: "openai", id: "gpt-every-race-a" }, { app: "openai", id: "gpt-every-race-b" }];
  const jobsOf = (who) => state().auto[`${who.app}:${who.id}`].jobs ?? [];
  await call("auto_set", { endpoint: C2, on: true, everyTurn: true, reviewer: G2, paths: [{ path: work, fp: null, head: null }] });
  process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB = "delay:1500";
  try {
    await end(C2, "Five.");
    await until(() => jobsOf(C2).length === 1);
    await call("auto_set", { endpoint: C2, on: true, everyTurn: false });
    await sleep(2500);
    assert.equal(reviewsTo(G2).length, 0, "switched to key moments while it was put together: nothing sent");
    await call("auto_set", { endpoint: C2, on: true, everyTurn: true });
    await end(C2, "Six.");
    await until(() => jobsOf(C2).length === 1);
    await call("auto_set", { endpoint: C2, on: true, reviewer: G3 });
    await until(() => reviewsTo(G3)[0], 10000);
    assert.equal(reviewsTo(G2).length, 0, "the reviewer it was put together for isn't the one any more");
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB;
  }
  // the agent's own code review of exactly the turn's end: one still open
  // counts; one closed unanswered doesn't
  await call("auto_set", { endpoint: C2, on: true, reviewer: G2 });
  const tracked = state().links[reviewsTo(G3)[0].linkId].reqPaths[0].path; // as the bridge names it
  // the reviews of one turn (an unanswered fake review times out within
  // seconds on this test's scaled clock and is sent again: those aren't counted)
  const reviewsOfTurn = (last) => reviewsTo(G2).filter((m) => m.text.includes(`Agent's final message:\n${last}\n`) && !state().links[m.linkId].retry);
  // the reviewer answers what it gets, so nothing waits long enough here to be
  // sent again
  const approver = setInterval(() => {
    for (const m of reviewsTo(G2).filter((x) => !x.answeredAt && state().links[x.linkId]?.active))
      call("advise", { endpoint: G2, requestId: m.id, decision: "approved" }).catch(() => {});
  }, 100);
  const covered = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"op":"turn_covered"')).length;
  // the turn's review was sent, or it was found covered (counted from before its Stop)
  const turnSettled = async (last, coveredBefore) => {
    await until(() => reviewsOfTurn(last).length || covered() > coveredBefore, 10000);
    await until(() => !jobsOf(C2).some((j) => j.lastMessage === last), 10000);
  };
  const ownTurn = async (n, close) => {
    await runHook("claude", "prompt", { session_id: C2.id, cwd: work, prompt: `Turn ${n}.`, prompt_id: `p${n}` });
    await sleep(700);
    const own = await call("link_create", { primary: C2, advisor: G2, request: "mine", reqPaths: [{ path: tracked, fp: fingerprint(tracked, { fresh: true }).hash, head: null }] });
    if (close) await call("link_close", { linkId: own.id });
    const before = covered();
    await runHook("claude", "stop", { session_id: C2.id, cwd: work, prompt_id: `p${n}`, last_assistant_message: `Turn ${n}.` });
    await turnSettled(`Turn ${n}.`, before); // reviewed, or found covered
    await call("link_close", { linkId: own.id });
    return reviewsOfTurn(`Turn ${n}.`).length;
  };
  assert.equal(await ownTurn(7, false), 0, "an open review of exactly that content covers the turn");
  assert.equal(await ownTurn(8, true), 1, "one closed unanswered doesn't");
  // compared with what the turn ended with, not with what is there when the
  // review is put together
  const f = path.join(work, "f.txt");
  const coverTurn = async (n, { reviewed, ended, later }) => {
    await runHook("claude", "prompt", { session_id: C2.id, cwd: work, prompt: `Turn ${n}.`, prompt_id: `p${n}` });
    await sleep(700);
    fs.writeFileSync(f, reviewed);
    // the agent's own review mustn't fail for this test's short deadline
    // before coverage is judged (a slow machine takes longer to get there)
    process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS = "600000";
    const own = await call("link_create", { primary: C2, advisor: G2, request: "mine", reqPaths: [{ path: tracked, fp: fingerprint(tracked, { fresh: true }).hash, head: null }] });
    fs.writeFileSync(f, ended);
    process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB = "delay:1200";
    try {
      const before = covered();
      await runHook("claude", "stop", { session_id: C2.id, cwd: work, prompt_id: `p${n}`, last_assistant_message: `Turn ${n}.` });
      await until(() => jobsOf(C2).some((j) => j.lastMessage === `Turn ${n}.`));
      fs.writeFileSync(f, later); // another turn changes it meanwhile
      await turnSettled(`Turn ${n}.`, before);
      // the agent's own review still counted when coverage was judged, so
      // only its content decided (not a review that had failed meanwhile)
      const ownLink = state().links[own.id];
      assert.ok(ownLink.active || ["approved", "changes_requested"].includes(ownLink.decision), `turn ${n}: the agent's own review was eligible`);
    } finally {
      delete process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB;
      delete process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS;
    }
    await call("link_close", { linkId: own.id });
    return reviewsOfTurn(`Turn ${n}.`).length;
  };
  assert.equal(await coverTurn(9, { reviewed: "A", ended: "B", later: "A" }), 1, "it ended with B, which the agent's review didn't cover");
  assert.equal(await coverTurn(10, { reviewed: "B", ended: "B", later: "C" }), 0, "it ended with exactly what the agent's review covered");
  // a path the Stop hook couldn't check in time is unknown: the turn is reviewed
  process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_BUDGET = "-1";
  try {
    assert.equal(await ownTurn(11, false), 1, "out of the hook's time: reviewed, not taken as covered");
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_BUDGET;
  }
  clearInterval(approver);
  await call("auto_set", { endpoint: C2, on: false });
  // one review out to a reviewer at a time: a chat's next turn waits until
  // its reviewer answered the last one; one still out to a reviewer auto mode
  // no longer has doesn't hold it back (so several can be open: below)
  {
    const C5 = { app: "claude", id: "claude-every-one" };
    const [G8, G9] = [{ app: "openai", id: "gpt-every-one-a" }, { app: "openai", id: "gpt-every-one-b" }];
    await call("auto_set", { endpoint: C5, on: true, everyTurn: true, reviewer: G8, paths: [{ path: work, fp: null, head: null }] });
    await end(C5, "one");
    const first = await until(() => reviewsTo(G8)[0], 10000);
    await end(C5, "two");
    await sleep(1500);
    assert.equal(reviewsTo(G8).length, 1, "the next waits while one is out");
    assert.equal(jobsOf(C5).length, 1, "kept in the queue");
    await call("advise", { endpoint: G8, requestId: first.id, decision: "approved" });
    await until(() => reviewsTo(G8)[1], 10000);
    await end(C5, "three");
    await until(() => jobsOf(C5).length === 1);
    await call("auto_set", { endpoint: C5, on: true, reviewer: G9 });
    await until(() => reviewsTo(G9)[0], 10000); // not held back by the one out to G8
    await call("auto_set", { endpoint: C5, on: false });
  }
  // two reviews open at once (the reviewer changed between them): the newer
  // requests changes, then the older is approved; that approval doesn't end
  // the fix loop, nor does the approval of a fix that isn't the last
  // "changes requested" (lastRejected)
  {
    const C4 = { app: "claude", id: "claude-every-order" };
    const [G5, G6b] = [{ app: "openai", id: "gpt-every-order" }, { app: "openai", id: "gpt-every-order-b" }];
    await call("auto_set", { endpoint: C4, on: true, everyTurn: true, reviewer: G5, paths: [{ path: work, fp: null, head: null }] });
    await end(C4, "first");
    const older = await until(() => reviewsTo(G5)[0], 10000);
    await call("auto_set", { endpoint: C4, on: true, reviewer: G6b });
    await end(C4, "second");
    const newer = await until(() => reviewsTo(G6b)[0], 10000);
    await call("advise", { endpoint: G6b, requestId: newer.id, decision: "changes_requested", blocking: [{ title: "Fix the second." }] });
    await call("advise", { endpoint: G5, requestId: older.id, decision: "approved" });
    let e = state().auto[`claude:${C4.id}`];
    assert.deepEqual([e.rounds, e.chain?.linkId], [1, newer.linkId], "the fix loop stays");
    assert.ok(!notesFor(C4).some((n) => /approved the fix/.test(n.text)), "not told the loop ended");
    // its fix turn: round 2 of that review, out to G6b; the reviewer changes
    // back, another turn's review is rejected; then round 2 is approved
    await call("wake_ack", { ids: [state().messages.find((m) => m.kind === "review-result" && m.linkId === newer.linkId).id], at: Date.now() }); // C4 is woken with it
    await end(C4, "fixed the second");
    const round2 = await until(() => reviewsTo(G6b)[1], 10000);
    assert.equal(state().links[round2.linkId].roundOf, newer.linkId);
    await call("auto_set", { endpoint: C4, on: true, reviewer: G5 });
    await end(C4, "third");
    const third = await until(() => reviewsTo(G5)[1], 10000);
    await call("advise", { endpoint: G5, requestId: third.id, decision: "changes_requested", blocking: [{ title: "Fix the third." }] });
    await call("advise", { endpoint: G6b, requestId: round2.id, decision: "approved" });
    e = state().auto[`claude:${C4.id}`];
    assert.deepEqual([e.rounds, e.chain?.linkId, e.lastRejected], [2, third.linkId, third.linkId], "an approved fix of an earlier rejection doesn't end the loop the last one opened");
    assert.ok(!notesFor(C4).some((n) => /approved the fix/.test(n.text)), "nor is it told so");
    await call("auto_set", { endpoint: C4, on: false });
  }
  // at the cap with several reviews open (each to the reviewer auto mode had
  // then): the second "changes requested" stops the loop; the rest come as
  // notes, and wake no one
  process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = "2";
  try {
    const C3 = { app: "claude", id: "claude-every-cap" };
    const G4 = ["a", "b", "c"].map((x) => ({ app: "openai", id: `gpt-every-cap-${x}` }));
    await call("auto_set", { endpoint: C3, on: true, everyTurn: true, reviewer: G4[0], paths: [{ path: work, fp: null, head: null }] });
    const open = [];
    for (const [i, last] of ["a", "b", "c"].entries()) {
      if (i) await call("auto_set", { endpoint: C3, on: true, reviewer: G4[i] });
      await end(C3, last);
      open.push(await until(() => reviewsTo(G4[i])[0], 10000));
    }
    for (const m of open) await call("advise", { endpoint: m.toEndpoint, requestId: m.id, decision: "changes_requested", blocking: [{ title: `fix ${m.id}` }] });
    const toC3 = (kind) => state().messages.filter((x) => x.toEndpoint.id === C3.id && x.kind === kind);
    assert.deepEqual([toC3("review-result").length, toC3("stop").length], [1, 1], "one fix wake, one stop, no more");
    assert.ok(notesFor(C3).some((n) => new RegExp(`fix ${open[2].id}`).test(n.text)), "the third answer is a note");
    assert.equal(state().auto[`claude:${C3.id}`].stopped, true);
    await call("auto_set", { endpoint: C3, on: false });
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS;
  }
  // an owner that went away with a turn's review still to send: the next
  // owner sends it (the job is in the state file)
  {
    const old = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-takeover-"));
    try {
      const job = { id: "j1", endpoint: { app: "claude", id: "c-takeover" }, turnId: "t1", generation: 0, startedAt: null, at: Date.now(), prompt: "Left behind.", lastMessage: "Done.", cwd: work, base: null, snap: null, ends: null };
      const entry = { on: true, since: 1, paths: { [work]: { approved: null, base: null } }, turns: 0, everyTurn: true, generation: 0, reviewer: { app: "claude", id: "c-takeover-reviewer" }, jobs: [job] };
      fs.writeFileSync(path.join(old, "state.json"), JSON.stringify({ seq: 5, messages: [], links: {}, linkSeq: 0, notes: [], endpoints: {}, auto: { "claude:c-takeover": entry } }));
      const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
      const script = `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); await new Promise((r) => setTimeout(r, 4000)); process.exit(0);`;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: old, AGENT_REVIEW_BRIDGE_PORT: port(3) } });
      const after = JSON.parse(fs.readFileSync(path.join(old, "state.json"), "utf8"));
      const req = after.messages.find((x) => x.kind === "review-request" && x.toEndpoint.id === "c-takeover-reviewer");
      assert.match(req?.text ?? "", /User's message:\nLeft behind\./, "the next owner sent it");
      assert.equal(after.auto["claude:c-takeover"].jobs.length, 0);
    } finally {
      fs.rmSync(old, { recursive: true, force: true });
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  console.log("18 every turn: a job left by an owner that went away is sent by the next one; held at ChatGPT's limit and sent once it opens; a failed review, a build that fails or takes too long, and a silent Claude reviewer are told once, as notes; a switch or a new reviewer while it's put together, an own review closed unanswered, coverage judged at the turn's end (unknown when the hook ran out of time), a failed review sent again (while unavailable as often as it takes, else three tries), a Stop hook cut short, out-of-order verdicts, several answers at the cap");
}

done("11-18");
