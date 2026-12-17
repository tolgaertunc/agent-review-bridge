// When the other side can't answer, continued from test-failure-5.mjs.
// Tests 42 to 47; shared set-up and helpers in failure-kit.mjs.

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

// 42. a Claude reviewer woken with a review that its turn didn't answer, the
// end of that turn taken in first: told all the same; woken and never ended
// (stopped by the user): told past the deadline, for a one-off review too
{
  const P = { app: "openai", id: "gpt-order-asker" };
  const R = { app: "claude", id: "claude-order-reviewer" };
  const a = await call("link_create", { primary: P, advisor: R, request: "First." });
  const ma = reqOf(a.id);
  const t = Date.now();
  await call("turn_ok", { endpoint: R, at: t });
  await call("wake_ack", { ids: [ma.id], at: t - 100 });
  const fa = await until(() => failedFor(ma.id)[0]);
  assert.match(fa.text, /the reviewer's turn ended without an answer/);
  assert.equal(state().links[a.id].active, false);
  const b = await call("link_create", { primary: P, advisor: R, request: "Second." });
  const mb = reqOf(b.id);
  await call("wake_ack", { ids: [mb.id], at: Date.now() });
  const fb = await until(() => failedFor(mb.id)[0], 10000);
  assert.match(fb.text, /woken with it and gave no answer within/);
  console.log("42 a Claude reviewer's turn end taken in before its wake still fails the unanswered review; woken and never ended, a one-off review fails past the deadline");
}

// 43. bridge_unlink takes back what it closed: a request not handed over yet
// is never sent; the reviewer leaving a turn's review puts that turn back in
// line as it was, and the chat hears it has no reviewer; the working chat
// stopping its own turn's review cancels it
{
  const W = { app: "openai", id: "gpt-unlink-worker" };
  const R = { app: "claude", id: "claude-unlink-reviewer" };
  const key = `openai:${W.id}`;
  await everyOn(W, R);
  await end2(W, "Left by its reviewer.");
  const first = await until(() => reviewsTo2(R)[0], 10000);
  const tries = state().links[first.linkId].turn?.tries;
  await call("link_close", { endpoint: R });
  const dropped = state().messages.find((x) => x.id === first.id);
  assert.ok(dropped.dropped && dropped.readAt, "not read yet: never sent (its listener won't wake it)");
  const requeued = await until(() => state().auto[key].jobs?.find((j) => j.retry === first.linkId));
  assert.equal(requeued.tries, tries, "back in line as it was: no try used up");
  assert.equal(requeued.lastMessage, "Left by its reviewer.");
  assert.equal(state().auto[key].reviewer, null, "no reviewer now");
  await until(() => notesFor2(W).some((n) => /has no reviewer yet/.test(n.text)));
  await everyOn(W, R);
  const second = await until(() => reviewsTo2(R).find((x) => x.id !== first.id), 10000);
  await call("link_close", { endpoint: W });
  assert.ok(state().messages.find((x) => x.id === second.id).dropped, "taken back");
  await sleep(300);
  assert.equal((state().auto[key].jobs ?? []).length, 0, "the working chat's own unlink cancels its turn's review");
  await call("auto_set", { endpoint: W, on: false });
  // a ChatGPT reviewer that leaves after its request reached it: that can't
  // be taken back (its answer is refused), and the turn goes back in line
  const W2 = { app: "claude", id: "claude-unlink-worker" };
  const G2 = { app: "openai", id: "gpt-unlink-reviewer" };
  await everyOn(W2, G2);
  await end2(W2, "Left by a ChatGPT reviewer.");
  const sent = await until(() => reviewsTo2(G2).find((m) => m.dispatch?.state === "sent"), 10000);
  await call("link_close", { endpoint: G2 });
  assert.ok(!state().messages.find((x) => x.id === sent.id).dropped, "it had reached its chat: not taken back");
  await until(() => state().auto[`claude:${W2.id}`].jobs?.some((j) => j.retry === sent.linkId));
  await assert.rejects(call("advise", { endpoint: G2, requestId: sent.id, decision: "approved" }), /belongs to a closed link/, "its answer refused");
  await call("auto_set", { endpoint: W2, on: false });
  console.log("43 unlink takes back what it closed; the reviewer leaving puts the turn back in line as it was, told; the working chat's own unlink cancels");
}

// 44. a turn's review held behind one still out doesn't look whether ChatGPT
// is open (nor say it's closed); once it can go, a closed ChatGPT is looked
// at again later each time, sooner again after a new turn
{
  const W = { app: "claude", id: "claude-closed-order" };
  const G = { app: "openai", id: "gpt-closed-order" };
  await everyOn(W, G);
  await end2(W, "First, while open.");
  const first = await until(() => reviewsTo2(G)[0], 10000);
  const waits = () =>
    fs
      .readFileSync(path.join(dir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x))
      .filter((e) => e.op === "turn_wait_closed");
  const waits0 = waits().length;
  process.env.AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING = "0";
  try {
    await end2(W, "Second, held.");
    await sleep(1000);
    assert.ok(!notesFor2(W).some((n) => /ChatGPT Desktop is closed/.test(n.text)), "held behind the review out: no look, no 'closed' note");
    assert.equal(waits().length, waits0);
    await call("advise", { endpoint: G, requestId: first.id, decision: "approved" });
    await until(() => notesFor2(W).some((n) => /ChatGPT Desktop is closed/.test(n.text)), 8000);
    await until(() => waits().length >= waits0 + 4, 8000);
    const grown = waits().slice(waits0).map((e) => e.ms);
    assert.ok(grown.every((ms, i) => i === 0 || ms >= grown[i - 1]) && grown.at(-1) > grown[0], `looked at again later each time (${grown.join(", ")})`);
    const mark = waits().length;
    await end2(W, "Third, a new turn.");
    await until(() => waits().slice(mark).some((e) => e.ms === grown[0]), 8000);
  } finally {
    process.env.AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING = "1";
  }
  await until(() => reviewsTo2(G).some((m) => /Second, held\./.test(m.text)), 10000);
  await call("auto_set", { endpoint: W, on: false });
  console.log("44 a review held behind one out doesn't look at ChatGPT; a closed ChatGPT is looked at later each time, sooner after a new turn");
}

// 45. the Stop hook reads the work tree within one budget: slow git doesn't
// take it past its time limit; what isn't read in time is unknown, and the
// turn is queued and its facts written all the same
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-budget-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(repo, `f${i}.txt`), `line ${i}\n`);
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: repo });
  const W = { app: "claude", id: "claude-budget" };
  const G = { app: "openai", id: "gpt-budget" };
  await call("auto_set", { endpoint: W, on: true, everyTurn: true, reviewer: G, paths: [{ path: repo, fp: null, head: null }] });
  process.env.AGENT_REVIEW_BRIDGE_TEST_GIT_DELAY = "700";
  process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_BUDGET = "1500";
  let took;
  try {
    const t = Date.now();
    await runHook("claude", "stop", { session_id: W.id, cwd: repo, last_assistant_message: "Slow git." });
    took = Date.now() - t;
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_GIT_DELAY;
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_STOP_BUDGET;
  }
  // without the budget, its git calls alone (700 ms each) take about 5 s
  assert.ok(took < 4000, `within its budget (${took} ms)`);
  const req = await until(() => reviewsTo2(G).find((m) => /Slow git\./.test(m.text)), 15000);
  assert.match(req.text, /This turn's own changes: not available/, "the snapshot not read in time: unknown");
  await call("auto_set", { endpoint: W, on: false });
  fs.rmSync(repo, { recursive: true, force: true });
  console.log(`45 the Stop hook reads the work tree within one budget (slow git: ${took} ms); what isn't read in time is unknown, the turn is still reviewed`);
}

// 46. an owner of the version just before this one (one protocol lower:
// one left running after an update) never serves a client of this one: it
// steps down, the client takes over, and a setting made from what was read
// before a change is refused (an older client gets only a ping from it:
// case 29)
{
  const older = PROTOCOL - 1;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-proto-"));
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(7) };
  delete env.AGENT_REVIEW_BRIDGE_TEST_PROTOCOL;
  const E = { app: "claude", id: "claude-proto" };
  const old = spawn(process.execPath, ["--input-type=module", "-e", `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); console.log("owner"); setInterval(() => {}, 1000);`], {
    env: { ...env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: String(older) },
  });
  try {
    await new Promise((r) => old.stdout.once("data", r));
    const script =
      `const b = await import(${JSON.stringify(brokerUrl)}); const E = ${JSON.stringify(E)};` +
      `const rev = (await b.call("status", { endpoint: E })).autoRev;` +
      `await b.call("auto_set", { endpoint: E, on: false });` +
      `const late = await b.call("auto_set", { endpoint: E, on: true, everyTurn: true, expect: rev });` +
      `console.log(JSON.stringify({ rev, late, owner: (await b.call("ping")).protocol })); process.exit(0);`;
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8", timeout: 20_000 }).trim().split("\n").at(-1));
    assert.equal(out.rev, 0);
    assert.deepEqual(out.late, { stale: true }, "the expect check applies: the old owner didn't serve it");
    assert.equal(out.owner, PROTOCOL, "the new client owns the broker now");
    const events = fs.readFileSync(path.join(d, "events.jsonl"), "utf8");
    assert.match(events, new RegExp(`"op":"broker-step-down","pid":\\d+,"protocol":${older}\\b`), "the old owner stepped down");
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")).auto?.[`claude:${E.id}`]?.on ?? false, false, "auto mode stayed off");
  } finally {
    old.kill();
    fs.rmSync(d, { recursive: true, force: true });
  }
  console.log(`46 an owner of the version before this one (protocol ${older}) steps down for this version's client (${PROTOCOL}), which takes over: the expect check applies`);
}

// 47. an answer after the bridge said none was coming (the reviewer's turn
// ended without one) is taken while nothing replaced it: a one-off review's
// answer reaches its requester, marked; a second copy is refused; not once a
// next round went out, nor after an unlink. A turn's review: taken while its
// retry is still in line (dropped then, a build of it already running
// stops), not after auto mode is off
{
  const P = { app: "openai", id: "gpt-late-asker" };
  const R = { app: "claude", id: "claude-late-reviewer" };
  const silent = async (linkId) => {
    const m = reqOf(linkId);
    const t = Date.now();
    await call("wake_ack", { ids: [m.id], at: t });
    await call("turn_ok", { endpoint: R, at: t + 10 });
    await until(() => failedFor(m.id)[0]);
    return m;
  };
  const a = await call("link_create", { primary: P, advisor: R, request: "Late one." });
  const ma = await silent(a.id);
  const late = await call("advise", { endpoint: R, requestId: ma.id, decision: "approved" });
  assert.match(late.text, /This answer came after the bridge told you none was coming/);
  assert.equal(state().links[a.id].decision, "approved", "taken");
  await assert.rejects(call("advise", { endpoint: R, requestId: ma.id, decision: "approved" }), /already answered/, "a second copy refused");
  const b = await call("link_create", { primary: P, advisor: R, request: "Late two." });
  const mb = await silent(b.id);
  await call("link_continue", { primary: P, roundOf: b.id, request: "Again." });
  await assert.rejects(call("advise", { endpoint: R, requestId: mb.id, decision: "approved" }), /belongs to a closed link/, "after a next round: refused");
  const c = await call("link_create", { primary: P, advisor: R, request: "Late three." });
  const mc = await silent(c.id);
  await call("link_close", { endpoint: P });
  await assert.rejects(call("advise", { endpoint: R, requestId: mc.id, decision: "approved" }), /belongs to a closed link/, "after an unlink: refused");
  // a late approval doesn't undo the approval of a review asked for after it
  const AP = { app: "claude", id: "claude-late-approvals" };
  const lp = path.join(work2, "late-approved.txt");
  await call("auto_set", { endpoint: AP, on: true, reviewer: R, paths: [{ path: lp, fp: null, head: null }] });
  const older = await call("link_create", { primary: AP, advisor: R, request: "Older.", reqPaths: [{ path: lp, fp: "older-content", head: null }] });
  const mo = await silent(older.id);
  await sleep(5);
  const newer = await call("link_create", { primary: AP, advisor: R, request: "Newer.", reqPaths: [{ path: lp, fp: "newer-content", head: null }] });
  await call("advise", { endpoint: R, requestId: reqOf(newer.id).id, decision: "approved" });
  await call("advise", { endpoint: R, requestId: mo.id, decision: "approved" });
  assert.equal(state().auto[`claude:${AP.id}`].paths[lp].approved, "newer-content", "the newer review's approval stands");
  await call("auto_set", { endpoint: AP, on: false });
  // a turn's review, its retry being put together when the answer comes
  const W = { app: "openai", id: "gpt-late-worker" };
  await everyOn(W, R);
  process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS = "50";
  process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB = "delay:2000";
  try {
    await end2(W, "Late turn.");
    const first = await until(() => reviewsTo2(R).find((m) => /Late turn\./.test(m.text)), 15000);
    const t = Date.now();
    await call("wake_ack", { ids: [first.id], at: t });
    await call("turn_ok", { endpoint: R, at: t + 10 });
    await until(() => state().auto[`openai:${W.id}`].jobs?.some((j) => j.retry === first.linkId), 8000);
    await sleep(500); // its retry is being put together now
    await call("advise", { endpoint: R, requestId: first.id, decision: "approved" });
    assert.ok(!(state().auto[`openai:${W.id}`].jobs ?? []).some((j) => j.retry === first.linkId), "the retry dropped");
    await sleep(3000);
    assert.equal(reviewsTo2(R).filter((m) => /Late turn\./.test(m.text)).length, 1, "and never sent: the build stopped");
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_TURNJOB;
  }
  // auto mode off before the answer: its retry is gone, the answer refused
  process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS = "60000";
  try {
    await end2(W, "Turned off first.");
    const second = await until(() => reviewsTo2(R).find((m) => /Turned off first\./.test(m.text)), 15000);
    const t = Date.now();
    await call("wake_ack", { ids: [second.id], at: t });
    await call("turn_ok", { endpoint: R, at: t + 10 });
    await until(() => state().auto[`openai:${W.id}`].jobs?.some((j) => j.retry === second.linkId), 8000);
    await call("auto_set", { endpoint: W, on: false });
    await assert.rejects(call("advise", { endpoint: R, requestId: second.id, decision: "approved" }), /belongs to a closed link/, "after auto mode off: refused");
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS;
  }
  console.log("47 a late answer after the no-answer notice is taken while nothing replaced it (one-off, and a turn's review whose retry was still in line: dropped, its build stopped); refused after a next round, an unlink or auto mode off, and as a second copy");
}

done("42-47");
