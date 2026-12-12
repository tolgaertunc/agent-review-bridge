// When the other side can't answer: a ChatGPT turn that fails (a usage limit),
// a Claude turn ended by an API error (StopFailure), and the limits check.
// Throwaway data dir, ChatGPT faked through <data dir>/fake-codex.json, and the
// watch's timing scaled down (first checks after ~20 ms, deadline ~4 s).

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-failure-"));
Object.assign(process.env, {
  AGENT_REVIEW_BRIDGE_DIR: dir,
  AGENT_REVIEW_BRIDGE_PORT: "7487",
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1",
  AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.0002",
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"),
  // ChatGPT Desktop counts as running unless a step says otherwise
  AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1",
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const fakeFile = path.join(dir, "fake-codex.json");
const fake = (obj) => fs.writeFileSync(fakeFile, JSON.stringify(obj));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(25);
  }
}
const hook = path.resolve(import.meta.dirname, "../src/hook.mjs");
function runHook(app, event, input, { killAfter } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [hook, "--app", app, "--event", event], { env: process.env });
    let out = "";
    let err = "";
    const timer = killAfter && setTimeout(() => p.kill(), killAfter);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err });
    });
    p.stdin.end(JSON.stringify({ hook_event_name: event, cwd: ".", ...input }));
  });
}

const CLAUDE = { app: "claude", id: "claude-fail-1" };
const CLAUDE2 = { app: "claude", id: "claude-fail-2" };
const GPT = { app: "openai", id: "gpt-fail-thread" };

// 1. app-server calls never wait for ever: a server that doesn't answer
// initialize, or that dies during a read, fails the call in time
{
  const { readLimits, turnOf, summarizeLimits } = await import("../src/codex.mjs");
  if (process.platform !== "win32") {
    const bins = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-fakebin-"));
    const script = (name, body) => {
      const f = path.join(bins, name);
      fs.writeFileSync(f, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
      return f;
    };
    const silent = script("silent", "process.stdin.resume();");
    const dies = script(
      "dies",
      `require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
       if (m.method === "initialize") process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + "\\n"); else if (m.id) process.exit(3); });`,
    );
    // answers the way the app-server does (shapes measured on a real thread)
    const replies = script(
      "replies",
      `const turns = { data: [
         { id: "t2", status: "completed", completedAt: 5, items: [{ type: "userMessage", id: "u2", clientId: "other", content: [] }] },
         { id: "t1", status: "failed", completedAt: 4, error: { message: "limit", codexErrorInfo: "usageLimitExceeded" },
           items: [{ type: "userMessage", id: "u1", clientId: "mine", content: [] }, { type: "agentMessage", id: "a1", text: "" }] } ], nextCursor: null };
       const queue = { data: [{ id: "q1", clientUserMessageId: "queued-one", input: [] }] };
       require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (!m.id) return;
         const result = m.method === "thread/turns/list" ? turns : m.method === "thread/queue/list" ? queue : {};
         process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n"); });`,
    );
    delete process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX;
    try {
      process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = replies;
      assert.deepEqual(await turnOf("t", "mine"), { state: "failed", error: { message: "limit", codexErrorInfo: "usageLimitExceeded" }, completedAt: 4 });
      assert.deepEqual(await turnOf("t", "queued-one"), { state: "queued" });
      assert.deepEqual(await turnOf("t", "nope"), { state: "unknown" });
      process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = silent;
      let t0 = Date.now();
      await assert.rejects(readLimits({ timeoutMs: 300 }), /didn't answer initialize|no answer/);
      assert.ok(Date.now() - t0 < 2000, "an initialize that never answers is given up on");
      process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = dies;
      t0 = Date.now();
      await assert.rejects(turnOf("t", "c", { timeoutMs: 2000 }), /exited/);
      assert.ok(Date.now() - t0 < 1500, "a server that dies mid-read fails the read at once");
      // a send called off while the app-server comes up queues nothing (the
      // production sendToThread, not the fake); one still wanted is queued
      const rpcs = path.join(bins, "rpcs.log");
      process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = script(
        "slowstart",
        `const fs = require("fs"); require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (!m.id) return;
         fs.appendFileSync(${JSON.stringify(rpcs)}, m.method + "\\n");
         const reply = () => process.stdout.write(JSON.stringify({ id: m.id, result: m.method === "thread/queue/add" ? { queuedSubmission: { id: "q-new" } } : {} }) + "\\n");
         if (m.method === "initialize") setTimeout(reply, 600); else reply(); });`,
      );
      const { sendToThread, NOT_WANTED } = await import("../src/codex.mjs");
      let wanted = true;
      const off = sendToThread("t-off", "called off", { wanted: () => wanted, wake: false });
      setTimeout(() => (wanted = false), 100);
      await assert.rejects(off, new RegExp(NOT_WANTED));
      assert.ok(!fs.readFileSync(rpcs, "utf8").includes("thread/queue/add"), "nothing queued after it was called off");
      const sent = await sendToThread("t-on", "still wanted", { wanted: () => true, wake: false, clientId: "c-on" });
      assert.deepEqual(sent, { queued: "q-new", clientId: "c-on" }, "a send still wanted is queued");
      assert.match(fs.readFileSync(rpcs, "utf8"), /thread\/queue\/add/);
    } finally {
      delete process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN;
      process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX = "1";
      fs.rmSync(bins, { recursive: true, force: true });
    }
  }
  // the limits as the bridge reads them
  const full = { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt: 2_000_000_000 }, secondary: { usedPercent: 40, resetsAt: 2_100_000_000 }, credits: { hasCredits: false } } };
  assert.deepEqual(summarizeLimits(full).blocked, true);
  assert.equal(summarizeLimits(full).resetsAt, 2_000_000_000_000, "the full window's reset");
  assert.equal(summarizeLimits({ ...full, rateLimits: { ...full.rateLimits, credits: { hasCredits: true } } }).blocked, false, "credits still allow use");
  assert.equal(summarizeLimits({}).blocked, false, "nothing known: not blocked");
  fake({ hang: true });
  await assert.rejects(readLimits({ timeoutMs: 100 }), /hang/, "a read that hangs fails in time");
  fake({});
  console.log("1 a turn is found by its prompt's id in app-server answers; calls are time-limited (silent initialize, death mid-read); limits read as blocked only without credits");
}

// 2. a watch record survives a broker takeover: an owner in another process
// queues the request and dies; this process takes over and follows it. (Both
// owners before it run an older protocol, 13: an older version doesn't take
// over state a newer one wrote, see 34.)
const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
const first = spawn(
  process.execPath,
  ["--input-type=module", "-e", `const b=await import(${JSON.stringify(brokerUrl)});const r=await b.call("link_create",{primary:${JSON.stringify(CLAUDE)},advisor:${JSON.stringify(GPT)},request:"Review before takeover."});console.log(r.id);setInterval(()=>{},1000);`],
  { env: { ...process.env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "13" } },
);
const takeoverLink = (await new Promise((r) => first.stdout.once("data", r))).toString().trim();
const reqOf = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request");
await until(() => reqOf(takeoverLink)?.watch?.clientId);
first.kill();
await sleep(100);
// a second owner runs older code (protocol 13), queues a request whose send
// fails late, and steps down when this newer process calls: its late error
// must not touch the state the new owner keeps
fake({ deliverRejectAfter: 1500 });
const second = spawn(
  process.execPath,
  ["--input-type=module", "-e", `const b=await import(${JSON.stringify(brokerUrl)});const r=await b.call("link_create",{primary:${JSON.stringify(CLAUDE)},advisor:${JSON.stringify(GPT)},request:"Review by an older owner."});console.log(r.id);setInterval(()=>{},1000);`],
  { env: { ...process.env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "13" } },
);
const olderLink = (await new Promise((r) => second.stdout.once("data", r))).toString().trim();
const olderReq = await until(() => reqOf(olderLink)?.dispatch?.clientId && reqOf(olderLink));
fake({ deliverRejectAfter: 1500, turns: { [olderReq.dispatch.clientId]: { state: "queued" } } });
const { call, PROTOCOL } = await import("../src/broker.mjs");
await call("status"); // takes over: the older owner steps down
await sleep(50);
await call("status"); // the stuck send is checked against the thread
await until(() => reqOf(olderLink).dispatch.state === "sent");
await sleep(1800); // the older owner's send fails now
assert.equal(reqOf(olderLink).dispatch.state, "sent", "a stepped-down owner's late error is dropped");
assert.equal(state().links[olderLink].active, true);
second.kill();
await call("link_close", { linkId: olderLink });
fake({});
const failedFor = (id) => state().messages.filter((m) => m.kind === "failed" && m.about === id);
{
  const m = reqOf(takeoverLink);
  fake({ turns: { [m.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "You've hit your usage limit. Try again at 3:55 AM.", codexErrorInfo: "usageLimitExceeded" } } } });
  const n = await until(() => failedFor(m.id)[0]);
  assert.deepEqual(n.toEndpoint, CLAUDE);
  assert.equal(n.from, "bridge");
  assert.match(n.text, /The ChatGPT chat gpt-fail-thread can't answer m\d+: its turn failed: You've hit your usage limit\. Try again at 3:55 AM\. \(usageLimitExceeded\)\. No review result was received\./);
  const link = state().links[takeoverLink];
  assert.equal(link.active, false);
  assert.equal(link.decision, "failed");
  await sleep(300);
  assert.equal(failedFor(m.id).length, 1, "one notice, however many checks run");
  assert.equal(state().messages.find((x) => x.id === n.id).watch, undefined, "a notice is never watched itself");
  const { inlineText } = await import("../src/broker.mjs");
  assert.match(inlineText(n), /^AGENT-REVIEW-BRIDGE: No answer is coming to m\d+/);
  assert.match(inlineText(n), /Tell the user, in their language, and don't wait for that answer/);
  console.log("2 a failed ChatGPT turn (usage limit) reaches the requester once, after a broker takeover too; the review closes; a stepped-down owner's late send error changes nothing");
}

// 3. only the turn that carries the request's own id counts; a turn still
// queued or running keeps the watch going past the early checks
{
  const { id } = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Second review." });
  const m = await until(() => reqOf(id)?.watch?.clientId && reqOf(id));
  fake({ turns: { "someone-else": { state: "failed", completedAt: 1, error: { message: "other" } }, [m.watch.clientId]: { state: "queued" } } });
  await until(() => reqOf(id).watch.checks >= 4);
  fake({ turns: { [m.watch.clientId]: { state: "inProgress" } } });
  await until(() => reqOf(id).watch.checks >= 6);
  // a turn still running in the desktop app reads as "interrupted", without an end time
  fake({ turns: { [m.watch.clientId]: { state: "interrupted", completedAt: null } } });
  await until(() => reqOf(id).watch.checks >= 8);
  assert.equal(failedFor(m.id).length, 0, "an unrelated failed turn, a queued, running or still-open one: no notice");
  fake({ turns: { [m.watch.clientId]: { state: "completed", completedAt: 1 } } });
  const n = await until(() => failedFor(m.id)[0]);
  assert.match(n.text, /the reviewer's turn ended without an answer/);
  console.log("3 unrelated turns ignored; queued, running and still-open (interrupted without an end) ones followed; a turn that ends without an answer is told");
}

// 4. an answer that arrived is never undone by a later failure
{
  const { id } = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Third review." });
  const m = await until(() => reqOf(id)?.watch?.clientId && reqOf(id));
  await call("advise", { endpoint: GPT, requestId: m.id, decision: "approved" });
  fake({ turns: { [m.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "crashed while writing" } } } });
  await sleep(300);
  assert.equal(failedFor(m.id).length, 0);
  assert.equal(state().links[id].decision, "approved");
  console.log("4 a review answered before its turn failed stays answered");
}

// 5. the deadline: no answer confirmed, even while every read hangs
{
  const { id } = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Fourth review." });
  const m = await until(() => reqOf(id)?.watch?.clientId && reqOf(id));
  fake({ hang: true });
  const n = await until(() => failedFor(m.id)[0], 8000);
  assert.match(n.text, /no answer was confirmed within \d+ hours/);
  fake({});
  console.log("5 past the deadline the requester hears that no answer was confirmed, though the reads hang");
}

// 6. Claude as the reviewer: an API error ends the woken turn (StopFailure)
const gptPrimary = { app: "openai", id: "gpt-asker" };
{
  const { id } = await call("link_create", { primary: gptPrimary, advisor: CLAUDE2, request: "Review this, Claude." });
  const m = reqOf(id);
  const woke = await runHook("claude", "listen", { session_id: CLAUDE2.id });
  assert.equal(woke.code, 2, "the listener wakes the session");
  await until(() => state().messages.find((x) => x.id === m.id).wokenAt);
  await runHook("claude", "stopfail", { session_id: CLAUDE2.id, error: "rate_limit", error_details: "You've hit your limit · resets 4am" });
  const n = await until(() => failedFor(m.id)[0]);
  assert.deepEqual(n.toEndpoint, gptPrimary);
  assert.match(n.text, /The Claude Code session claude-fail-2 can't answer m\d+: an error ended its turn \(rate_limit: You've hit your limit · resets 4am\)\. No review result was received\./);
  await until(() => state().messages.find((x) => x.id === n.id).dispatch, 2000); // handed to the ChatGPT thread
  const st = await call("status", { endpoint: gptPrimary });
  assert.equal(state().endpoints["claude:claude-fail-2"].lastFailure.error, "rate_limit");
  assert.equal(st.lastFailures["claude:claude-fail-2"], undefined, "the review link closed, so it isn't linked any more");
  // a repeated hook doesn't tell twice
  await runHook("claude", "stopfail", { session_id: CLAUDE2.id, error: "rate_limit" });
  await sleep(200);
  assert.equal(failedFor(m.id).length, 1);
  console.log("6 Claude's StopFailure tells the ChatGPT requester once; its failure is recorded");
}

// 7. plain messages to Claude: one handled by a turn that ended normally is
// settled; one whose turn failed gets a notice, and its link stays open. A
// one-off review whose reviewer's turn ended without an answer is told, as a
// ChatGPT reviewer's is
{
  const { id } = await call("link_create", { primary: gptPrimary, advisor: CLAUDE2, request: "Another review." });
  await runHook("claude", "listen", { session_id: CLAUDE2.id });
  await runHook("claude", "stop", { session_id: CLAUDE2.id });
  await until(() => state().messages.find((x) => x.id === reqOf(id).id).settledAt);
  assert.equal(state().endpoints["claude:claude-fail-2"].lastFailure, undefined, "a normal end clears the failure");
  const unanswered = await until(() => failedFor(reqOf(id).id)[0]);
  assert.deepEqual(unanswered.toEndpoint, gptPrimary);
  assert.match(unanswered.text, /can't answer m\d+: the reviewer's turn ended without an answer\. No review result was received\./);
  assert.equal(state().links[id].active, false, "that review closed");
  // plain messages to Claude ride on a link where it asks
  const { id: id2 } = await call("link_create", { primary: CLAUDE2, advisor: GPT, request: "Keep this open." });
  const sent = await call("send", { endpoint: GPT, text: "Any thoughts on the cache?", linkId: id2 });
  await runHook("claude", "listen", { session_id: CLAUDE2.id });
  await until(() => state().messages.find((x) => x.id === sent.id).wokenAt);
  await runHook("claude", "stopfail", { session_id: CLAUDE2.id, error: "overloaded" });
  const n = await until(() => failedFor(sent.id)[0]);
  assert.match(n.text, /No reply was received/);
  assert.equal(state().links[id2].active, true, "a plain message's failure leaves the link alone");
  // a sender is warned about a chat last seen failing
  const again = await call("send", { endpoint: GPT, text: "Still there?", linkId: id2 });
  assert.equal(again.lastFailure.error, "overloaded");
  assert.equal((await call("status", { endpoint: GPT })).lastFailures["claude:claude-fail-2"].error, "overloaded");
  await call("link_close", { linkId: id2 });
  console.log("7 a Claude reviewer's turn that ends without an answer fails a one-off review, told; a Claude plain message whose turn failed is told; the link stays; senders are warned");
}

// 8. event times decide, not arrival order: a late success doesn't clear a
// newer failure, a late duplicate failure doesn't come back after a success
{
  const E = { app: "claude", id: "claude-fail-times" };
  const t = Date.now();
  await call("turn_failed", { endpoint: E, at: t + 200, error: "rate_limit" });
  await call("turn_ok", { endpoint: E, at: t + 100 });
  assert.equal(state().endpoints["claude:claude-fail-times"].lastFailure.at, t + 200, "an older success doesn't clear a newer failure");
  await call("turn_ok", { endpoint: E, at: t + 300 });
  await call("turn_failed", { endpoint: E, at: t + 200, error: "rate_limit" });
  assert.equal(state().endpoints["claude:claude-fail-times"].lastFailure, undefined, "a late duplicate failure doesn't come back");
  console.log("8 Claude turn events are applied by their own times");
}

// 9. a ChatGPT plain message whose turn failed tells its sender; one already
// replied to doesn't
{
  const { id } = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Keep this open." });
  const replied = await call("send", { endpoint: CLAUDE, text: "One question.", linkId: id });
  const plain = await call("send", { endpoint: CLAUDE, text: "Another one.", linkId: id });
  const msg = (mid) => state().messages.find((x) => x.id === mid);
  await until(() => msg(replied.id).watch?.clientId && msg(plain.id).watch?.clientId);
  await call("send", { endpoint: GPT, text: "Answer.", replyTo: replied.id });
  const err = { state: "failed", completedAt: 1, error: { message: "server overloaded", codexErrorInfo: "serverOverloaded" } };
  fake({ turns: { [msg(replied.id).watch.clientId]: err, [msg(plain.id).watch.clientId]: err } });
  const n = await until(() => failedFor(plain.id)[0]);
  assert.match(n.text, /server overloaded \(serverOverloaded\)\. No reply was received/);
  await sleep(200);
  assert.equal(failedFor(replied.id).length, 0, "replied to: no notice");
  await call("link_close", { linkId: id });
  console.log("9 a failed ChatGPT turn for a plain message tells its sender, unless it was replied to");
}

// 10. a send an owner left behind is checked against the thread by the owner
// that takes over, before anything is sent again: one whose queueing had
// begun is never sent again (no trace isn't proof it never got there); one
// whose queueing never began goes again, with the same id. The owner making
// a send never takes it for left behind (see test-config 8).
{
  const dir10 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-left-"));
  try {
    const P = { app: "openai", id: "gpt-left" };
    const old = Date.now() - 5 * 60_000;
    const m = (id, dispatch) => ({ id, from: "claude", to: "openai", toEndpoint: P, kind: "review-result", linkId: "L1", text: `Left ${id}.`, ts: old, readAt: null, dispatch: { state: "sending", at: old, attempt: 1, ...dispatch } });
    fs.writeFileSync(
      path.join(dir10, "state.json"),
      JSON.stringify({
        protocol: 39, seq: 3, linkSeq: 1, notes: [],
        links: { L1: { id: "L1", mode: "review", active: false, createdAt: old, closedAt: old, primary: P, advisor: { app: "claude", id: "c" }, advisories: [], round: 1, decision: "approved" } },
        messages: [m("m1", { clientId: "cid-queued", queueing: old }), m("m2", { clientId: "cid-never" }), m("m3", { clientId: "cid-unseen", queueing: Date.now() - 1000 }), m("m4", { clientId: "cid-unkept" })],
      }),
    );
    // the image beside state.json, newer, says m4's queueing began: state.json
    // never had that, so it never got that far (see queueing)
    const kept = JSON.parse(fs.readFileSync(path.join(dir10, "state.json"), "utf8"));
    kept.saveSeq = 1;
    fs.writeFileSync(path.join(dir10, "state.json"), JSON.stringify(kept));
    // (with the watch that checkpoint writes, which goes with it)
    fs.writeFileSync(path.join(dir10, "state.json.pending"), JSON.stringify({ ...kept, saveSeq: 2, messages: kept.messages.map((x) => (x.id === "m4" ? { ...x, dispatch: { ...x.dispatch, queueing: old }, watch: { clientId: "cid-unkept", since: old, next: 0, checks: 0 } } : x)) }));
    fs.writeFileSync(path.join(dir10, "fake-codex.json"), JSON.stringify({ turns: { "cid-queued": { state: "queued" } } }));
    const env10 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir10, AGENT_REVIEW_BRIDGE_PORT: "7480", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.01" };
    await new Promise((resolve) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", `const b=await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)});await b.call("status");setTimeout(()=>process.exit(0),1500);`], { env: env10 });
      p.on("close", resolve);
    });
    const st10 = JSON.parse(fs.readFileSync(path.join(dir10, "state.json"), "utf8"));
    const ev10 = fs.readFileSync(path.join(dir10, "events.jsonl"), "utf8");
    const sent = (cid) => ev10.split("\n").filter((l) => l.includes('"fake-codex-deliver"') && l.includes(cid)).length;
    const of = (id) => st10.messages.find((x) => x.id === id).dispatch;
    assert.equal(of("m1").state, "sent", "the thread had it");
    assert.equal(sent("cid-queued"), 0, "not sent twice");
    assert.equal(sent("cid-never"), 1, "never queued: sent again");
    assert.equal(of("m2").clientId, "cid-never", "with the same id");
    assert.equal(of("m3").state, "unconfirmed", "queueing begun, no trace: not known");
    assert.equal(sent("cid-unseen"), 0, "and not sent again");
    assert.equal(sent("cid-unkept"), 1, "a queueing only the image beside state.json had: sent, once");
    assert.equal(of("m4").state, "sent");
    assert.ok(st10.messages.find((x) => x.id === "m4").watch.since > old, "watched from the queueing that went, not the one that never did");
  } finally {
    fs.rmSync(dir10, { recursive: true, force: true });
  }
  // An older version's open send, carried over and kept only beside
  // state.json (its queueing counted as begun, see load), while state.json,
  // an older version's, has none recorded. That says nothing about queueing:
  // it isn't taken for never queued, nor sent again on a guess.
  // And a deadline passing while the send is being looked into decides
  // nothing: the lookup does (found queued: sent, the review still open).
  {
    const dir11 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-carried-"));
    const P = { app: "openai", id: "gpt-carried" };
    const C = { app: "claude", id: "claude-carried" };
    const old = Date.now() - 5 * 60_000;
    const run = (env, ms, steps = "") =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", `const b=await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)});await b.call("status");setInterval(()=>b.call("status").catch(()=>{}),300);${steps}setTimeout(()=>process.exit(0),${ms});`], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir11, AGENT_REVIEW_BRIDGE_PORT: "7480", ...env } });
        p.on("close", resolve);
      });
    try {
      const msg = (id, dispatch, extra) => ({ id, from: "claude", to: "openai", toEndpoint: P, kind: "review-result", linkId: "L1", text: `Carried ${id}.`, ts: old, readAt: null, dispatch, ...extra });
      const link = { id: "L1", mode: "review", active: false, createdAt: old, closedAt: old, primary: P, advisor: C, advisories: [], round: 1, decision: "approved" };
      const older = { protocol: 38, saveSeq: 1, seq: 3, linkSeq: 1, notes: [], links: { L1: link }, messages: [msg("m1", { state: "sending", at: old, attempt: 2, clientId: "cid-carried" })] };
      fs.writeFileSync(path.join(dir11, "state.json"), JSON.stringify(older));
      fs.writeFileSync(path.join(dir11, "state.json.pending"), JSON.stringify({ ...older, protocol: 39, saveSeq: 2, messages: [msg("m1", { state: "sending", at: old, attempt: 2, clientId: "cid-carried", queueing: old })] }));
      await run({}, 800);
      const st = JSON.parse(fs.readFileSync(path.join(dir11, "state.json"), "utf8"));
      const ev = fs.readFileSync(path.join(dir11, "events.jsonl"), "utf8");
      assert.notEqual(st.messages[0].dispatch.state, "resend", "not taken for never queued");
      assert.ok(!/"op":"fake-codex-deliver"[^\n]*cid-carried/.test(ev) && !ev.includes('"op":"not-queued"'), "not sent again");

      // a review whose send is left open (its queueing begun), its answer's
      // deadline long past; the thread can't be read at first, then has it queued
      fs.rmSync(path.join(dir11, "state.json.pending"), { force: true });
      fs.writeFileSync(path.join(dir11, "events.jsonl"), "");
      const review = { id: "L2", mode: "review", active: true, createdAt: old, primary: C, advisor: P, advisories: [], round: 1, request: "x" };
      const recent = Date.now() - 3000;
      fs.writeFileSync(
        path.join(dir11, "state.json"),
        JSON.stringify({ protocol: 39, saveSeq: 1, seq: 5, linkSeq: 2, notes: [], links: { L2: review }, messages: [{ id: "m5", from: "claude", to: "openai", toEndpoint: P, kind: "review-request", linkId: "L2", text: "Review this.", ts: old, readAt: null, dispatch: { state: "sending", at: recent, attempt: 1, clientId: "cid-open", queueing: old }, watch: { clientId: "cid-open", since: old, next: 0, checks: 3 } }] }),
      );
      fs.writeFileSync(path.join(dir11, "fake-codex.json"), JSON.stringify({ hang: true }));
      const events = () => fs.readFileSync(path.join(dir11, "events.jsonl"), "utf8");
      const owner = run({ AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.1", AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "60000" }, 9000);
      await until(() => /"op":"watch"[^\n]*"id":"m5"/.test(events()), 8000);
      fs.writeFileSync(path.join(dir11, "fake-codex.json"), JSON.stringify({ turns: { "cid-open": { state: "queued" } } }));
      await owner;
      const st5 = JSON.parse(fs.readFileSync(path.join(dir11, "state.json"), "utf8"));
      assert.equal(st5.messages.find((x) => x.id === "m5").dispatch.state, "sent", "the lookup found it");
      assert.equal(st5.links.L2.active, true, "the review stays open");
      assert.ok(!st5.messages.some((x) => x.kind === "failed"), "nobody told it failed");

      // the other order: the lookup finds the prompt queued first, and the
      // thread can't be read after that. The prompt is in the chat's queue: its
      // answer is waited for from now, so no deadline read fails the review
      fs.writeFileSync(path.join(dir11, "events.jsonl"), "");
      fs.writeFileSync(
        path.join(dir11, "state.json"),
        JSON.stringify({ protocol: 39, saveSeq: 1, seq: 6, linkSeq: 3, notes: [], links: { L3: { ...review, id: "L3" } }, messages: [{ id: "m6", from: "claude", to: "openai", toEndpoint: P, kind: "review-request", linkId: "L3", text: "Review this too.", ts: old, readAt: null, dispatch: { state: "sending", at: old, attempt: 1, clientId: "cid-late", queueing: old }, watch: { clientId: "cid-late", since: old, next: 0, checks: 3 } }] }),
      );
      fs.writeFileSync(path.join(dir11, "fake-codex.json"), JSON.stringify({ turns: { "cid-late": { state: "queued" } } }));
      const late = run({ AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.2", AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "60000" }, 6000);
      await until(() => /"op":"reconcile"[^\n]*"found":"queued"/.test(events()), 5000);
      fs.writeFileSync(path.join(dir11, "fake-codex.json"), JSON.stringify({ hang: true }));
      await late;
      const st6 = JSON.parse(fs.readFileSync(path.join(dir11, "state.json"), "utf8"));
      assert.match(events(), /"op":"watch"[^\n]*"id":"m6"/, "a read of the thread failed after the lookup");
      assert.equal(st6.messages.find((x) => x.id === "m6").dispatch.state, "sent");
      assert.equal(st6.links.L3.active, true, "the review stays open");
      assert.ok(!st6.messages.some((x) => x.kind === "failed"), "nobody told it failed");
    } finally {
      fs.rmSync(dir11, { recursive: true, force: true });
    }
  }
  // a late error from the first attempt doesn't undo a send the thread confirmed
  fake({ deliverRejectAfter: 400 });
  const c = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Late error." });
  const mc = await until(() => reqOf(c.id)?.dispatch?.clientId && reqOf(c.id));
  fake({ deliverRejectAfter: 400, turns: { [mc.dispatch.clientId]: { state: "queued" } } });
  await sleep(50);
  await call("status");
  await until(() => reqOf(c.id).dispatch.state === "sent");
  await sleep(600);
  assert.equal(reqOf(c.id).dispatch.state, "sent", "the late error is dropped");
  assert.equal(state().links[c.id].active, true);
  assert.equal(failedFor(mc.id).length, 0);
  await call("link_close", { linkId: c.id });
  // a send that fails: queued after all → sent; no trace → the requester is told
  fake({ deliverRejectAfter: 150 });
  const d = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Error but queued." });
  const md = await until(() => reqOf(d.id)?.dispatch?.clientId && reqOf(d.id));
  fake({ deliverRejectAfter: 150, turns: { [md.dispatch.clientId]: { state: "queued" } } });
  await until(() => reqOf(d.id).dispatch.state === "sent");
  assert.equal(failedFor(md.id).length, 0, "the thread had it: no notice");
  await call("link_close", { linkId: d.id });
  const e = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Error, not queued." });
  const me = await until(() => reqOf(e.id)?.dispatch?.clientId && reqOf(e.id));
  // (no trace after its queueing began: not known, so not sent again; at the
  // deadline the requester hears its delivery couldn't be confirmed)
  await until(() => reqOf(e.id).dispatch.state === "unconfirmed");
  const n = await until(() => failedFor(me.id)[0], 15_000);
  assert.match(n.text, /its delivery to the chat couldn't be confirmed/);
  // a failed send while the thread can't be read either: nothing is decided;
  // the watch confirms it later, or finds no trace and tells
  fake({ deliverRejectAfter: 150, hang: true });
  const g = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Unconfirmed, then queued." });
  const mg = await until(() => reqOf(g.id)?.dispatch?.state === "unconfirmed" && reqOf(g.id));
  assert.equal(state().links[g.id].active, true, "an unreadable thread doesn't close the review");
  fake({ turns: { [mg.dispatch.clientId]: { state: "queued" } } });
  await until(() => reqOf(g.id).dispatch.state === "sent");
  await sleep(200);
  assert.equal(failedFor(mg.id).length, 0);
  assert.equal(state().links[g.id].active, true);
  await call("link_close", { linkId: g.id });
  fake({ deliverRejectAfter: 150, hang: true });
  const h = await call("link_create", { primary: CLAUDE, advisor: GPT, request: "Unconfirmed, then no trace." });
  const mh = await until(() => reqOf(h.id)?.dispatch?.state === "unconfirmed" && reqOf(h.id));
  fake({});
  const nh = await until(() => failedFor(mh.id)[0], 15_000);
  assert.match(nh.text, /its delivery to the chat couldn't be confirmed/);
  console.log("10 a send left behind is checked first: not sent twice, sent again with the same id only if its queueing never began; a late error can't undo a confirmed send; a failed send with no trace stays unconfirmed and is told as not confirmed at the deadline; unreadable, it stays unconfirmed for the watch");
}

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
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: old, AGENT_REVIEW_BRIDGE_PORT: "7477" }, encoding: "utf8" });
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
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: old, AGENT_REVIEW_BRIDGE_PORT: "7478" } });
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

// 19-28: what Tolga's review of PR #25 asked for (every turn, mostly).
// Shared: a folder outside git, the reviews of one reviewer, a chat's notes.
const work2 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-tolga-"));
fs.writeFileSync(path.join(work2, "f.txt"), "x");
const reviewsTo2 = (to) => state().messages.filter((m) => m.kind === "review-request" && m.toEndpoint.id === to.id);
const notesFor2 = (who) => state().notes.filter((n) => n.to.id === who.id && !n.deliveredAt);
const end2 = (who, last, extra = {}) => runHook(who.app, "stop", { session_id: who.id, cwd: work2, last_assistant_message: last, ...extra });
const everyOn = (who, reviewer, extra = {}) => call("auto_set", { endpoint: who, on: true, everyTurn: true, reviewer, paths: [{ path: work2, fp: null, head: null }], ...extra });
const delivered2 = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.op === "fake-codex-deliver");
// an owner of its own over a copy of a state file: what it does in its first moments
async function ownerOver(stateObj, fakeObj, ms = 1500) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-owner-"));
  try {
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(stateObj));
    if (fakeObj) fs.writeFileSync(path.join(d, "fake-codex.json"), JSON.stringify(fakeObj));
    const script = `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); await new Promise((r) => setTimeout(r, ${ms})); process.exit(0);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7479" } });
    const events = fs.existsSync(path.join(d, "events.jsonl")) ? fs.readFileSync(path.join(d, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { state: JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")), events };
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

// 19. the watch's deadline is decided by one more read, never the clock
// alone: a request still in its thread's queue past the deadline isn't failed
// (nor sent again), with a live owner or a new one over old state (a machine
// that slept, an owner that was down); it settles when answered; one its
// thread doesn't have at the deadline fails once
{
  const C = { app: "claude", id: "claude-deadline" };
  const G = { app: "openai", id: "gpt-deadline" };
  const l = await call("link_create", { primary: C, advisor: G, request: "Review, queued behind others." });
  const m = await until(() => reqOf(l.id)?.watch?.clientId && reqOf(l.id));
  fake({ turns: { [m.watch.clientId]: { state: "queued" } } });
  const sends = delivered2().filter((e) => e.threadId === G.id).length;
  await sleep(5500); // past the deadline on this test's clock (about 4.3 s)
  assert.equal(state().links[l.id].active, true, "queued past the deadline: not failed");
  assert.ok(Date.now() - reqOf(l.id).watch.queuedAt < 2000, "seen queued, lately");
  assert.equal(state().messages.filter((x) => x.kind === "failed" && x.about === m.id).length, 0, "nobody told it failed");
  assert.equal(delivered2().filter((e) => e.threadId === G.id).length, sends, "nor sent again");
  await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
  await until(() => reqOf(l.id).watch.done, 4000);
  fake({});
  // a new owner over state whose last queued sighting is older than the deadline
  const old = Date.now() - 10 * 3600_000;
  const msg = { id: "m1", from: "claude", to: "openai", toEndpoint: G, kind: "review-request", linkId: "L1", text: "Old.", ts: old, readAt: old, dispatch: { state: "sent", at: old, clientId: "c-old", attempt: 1 }, watch: { clientId: "c-old", since: old, queuedAt: old, next: 0, checks: 3 } };
  const s0 = { seq: 1, messages: [msg], links: { L1: { id: "L1", mode: "review", active: true, createdAt: old, primary: C, advisor: G, advisories: [], round: 1 } }, linkSeq: 1, notes: [], endpoints: {}, auto: {} };
  const kept = await ownerOver(s0, { turns: { "c-old": { state: "queued" } } });
  assert.equal(kept.state.links.L1.active, true, "after a reload too: still queued, not failed");
  assert.ok(Date.now() - kept.state.messages[0].watch.queuedAt < 5000, "seen queued again");
  const gone = await ownerOver(s0, { turns: {} });
  assert.equal(gone.state.links.L1.active, false, "not in the thread at the deadline: failed");
  assert.equal(gone.state.messages.filter((x) => x.kind === "failed" && x.about === "m1").length, 1, "told once");
  console.log("19 the deadline is decided by a read: queued past it is no failure and no resend (live, and after a reload of old state), it settles when answered; not in the thread at the deadline fails once");
}

// 20. auto mode turned off: the reviews of its turns still open close, and
// those not handed over yet are never sent (ChatGPT) or woken (Claude), by
// this owner or a new one; a one-off review of the same chat goes on
{
  const C = { app: "claude", id: "claude-off-every" };
  const G = { app: "openai", id: "gpt-off-every" };
  const G1 = { app: "openai", id: "gpt-off-oneoff" };
  fake({ deliverHang: true }); // deliveries that never end: nothing handed over yet
  await everyOn(C, G);
  await end2(C, "Turn before off.");
  const req = await until(() => reviewsTo2(G)[0], 10000);
  const oneoff = await call("link_create", { primary: C, advisor: G1, request: "A one-off review." });
  await until(() => reqOf(oneoff.id)?.dispatch);
  await call("auto_set", { endpoint: C, on: false });
  const dropped = state().messages.find((x) => x.id === req.id);
  assert.equal(dropped.dropped, "auto mode turned off");
  assert.equal(dropped.dispatch.state, "dropped");
  assert.equal(state().links[req.linkId].active, false, "its review closed");
  assert.equal(state().links[oneoff.id].active, true, "the one-off goes on");
  assert.equal(reqOf(oneoff.id).dropped, undefined);
  // (the fake logs a delivery as it starts it: the hung first try is there)
  const tries = delivered2().filter((e) => e.text.includes("Turn before off.")).length;
  fake({});
  await call("status"); // a dispatch
  await sleep(300);
  assert.equal(delivered2().filter((e) => e.text.includes("Turn before off.")).length, tries, "never sent again");
  await assert.rejects(call("advise", { endpoint: G, requestId: req.id, decision: "approved" }), /belongs to a closed link/, "an answer to it is refused");
  const reloaded = await ownerOver(state(), {});
  assert.ok(!reloaded.events.some((e) => e.op === "fake-codex-deliver" && e.text.includes("Turn before off.")), "nor by a new owner");
  // a Claude reviewer: its request counts as read, so no listener wakes it
  const W = { app: "openai", id: "gpt-off-worker" };
  const R = { app: "claude", id: "claude-off-reviewer" };
  await everyOn(W, R);
  await end2(W, "Another turn before off.");
  const toR = await until(() => reviewsTo2(R)[0], 10000);
  await call("auto_set", { endpoint: W, on: false });
  const { pendingFor } = await import("../src/broker.mjs");
  assert.deepEqual(pendingFor(state(), R), [], "nothing wakes the Claude reviewer");
  assert.equal(state().messages.find((x) => x.id === toR.id).dropped, "auto mode turned off");
  const listen = await runHook("claude", "listen", { session_id: R.id });
  assert.equal(listen.code, 0, "its listener has nothing to wake it for");
  await call("link_close", { linkId: oneoff.id });
  // a delivery already starting when auto mode is turned off (its app-server
  // still coming up): called off before it is queued, nothing reaches the thread
  {
    const C2 = { app: "claude", id: "claude-off-starting" };
    const G2 = { app: "openai", id: "gpt-off-starting" };
    fake({ deliverDelay: 1000 });
    await everyOn(C2, G2);
    await end2(C2, "Starting when off.");
    const r2 = await until(() => reviewsTo2(G2)[0]?.dispatch?.state === "sending" && reviewsTo2(G2)[0], 10000);
    await call("auto_set", { endpoint: C2, on: false });
    await sleep(1500);
    fake({});
    assert.ok(!delivered2().some((e) => e.text.includes("Starting when off.")), "called off before it was queued");
    assert.equal(state().messages.find((x) => x.id === r2.id).dispatch.state, "dropped");
  }
  console.log("20 auto mode off: its open turn reviews close; not handed over yet: never sent (ChatGPT, also one whose delivery was starting) nor woken (Claude), also by a new owner; an answer refused; the chat's one-off review goes on");
}

// 21. an every-turn review answered after auto mode switched to key moments:
// the answer still comes, as a note (changes requested in full, an approval
// in one line), and wakes no one
{
  const C = { app: "claude", id: "claude-switched" };
  const G = { app: "openai", id: "gpt-switched" };
  await everyOn(C, G);
  await end2(C, "Turn before the switch.");
  const a = await until(() => reviewsTo2(G)[0], 10000);
  await call("auto_set", { endpoint: C, on: true, everyTurn: false });
  const r = await call("advise", { endpoint: G, requestId: a.id, decision: "changes_requested", blocking: [{ title: "Trim tabs too." }] });
  assert.equal(r.delivered, "next prompt");
  const note = notesFor2(C).find((n) => n.kind === "review" && /Trim tabs too/.test(n.text));
  assert.match(note?.text ?? "", /^On a turn reviewed before auto mode stopped reviewing every turn\./);
  assert.equal(state().messages.filter((x) => x.toEndpoint.id === C.id && x.kind === "review-result").length, 0, "no wake");
  await call("auto_set", { endpoint: C, on: false });
  console.log("21 an every-turn answer after a switch to key moments comes as a note, in full, without a wake");
}

// 22. auto mode reviewing every turn without a reviewer says how to get one:
// the code still waiting, else to call bridge_auto again
{
  const W = { app: "openai", id: "gpt-no-reviewer" };
  await call("auto_set", { endpoint: W, on: true, everyTurn: true, paths: [{ path: work2, fp: null, head: null }] });
  const bind = await call("link_create", { primary: W, request: "Bind.", autoReviewer: true, everyTurn: true });
  await end2(W, "Waits for a reviewer.");
  await until(() => notesFor2(W).some((n) => new RegExp(`has no reviewer yet, so the reviews of your turns wait for one: the chat that joins with code ${bind.joinCode} becomes it`).test(n.text)), 8000);
  await call("notes_ack", { ids: notesFor2(W).map((n) => n.id) }); // shown with a prompt
  await call("link_close", { linkId: bind.id });
  await end2(W, "Still waits.");
  await until(() => notesFor2(W).some((n) => /no reviewer yet[\s\S]*call bridge_auto with on and every_turn again/.test(n.text)), 8000);
  await call("auto_set", { endpoint: W, on: false });
  console.log("22 no reviewer: the note names the waiting code, else says to call bridge_auto again");
}

// 23. ChatGPT Desktop closed: a turn's review waits (said once) unless the
// user said to always open closed apps; then it goes (opening it)
{
  const C = { app: "claude", id: "claude-closed-gpt" };
  const G = { app: "openai", id: "gpt-closed" };
  process.env.AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING = "0";
  const cfg = path.join(process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
  try {
    await everyOn(C, G);
    await end2(C, "While ChatGPT is closed.");
    await until(() => notesFor2(C).some((n) => /The reviews of your turns wait: ChatGPT Desktop is closed/.test(n.text)), 8000);
    await call("notes_ack", { ids: notesFor2(C).map((n) => n.id) }); // shown with a prompt
    await sleep(500);
    assert.equal(reviewsTo2(G).length, 0, "held: nothing that would open it");
    assert.ok(!notesFor2(C).some((n) => /ChatGPT Desktop is closed/.test(n.text)), "said once while it waits, not with every prompt");
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ openClosedApps: "always" }));
    await until(() => reviewsTo2(G)[0], 10000);
  } finally {
    process.env.AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING = "1";
    fs.rmSync(cfg, { force: true });
  }
  await call("auto_set", { endpoint: C, on: false });
  console.log("23 ChatGPT closed: a turn's review waits (one note) unless closed apps are always opened");
}

// 24. a chat's waiting turns are capped: past ten, the oldest waiting go
// (never the one being sent), said once
{
  const C = { app: "claude", id: "claude-capped" };
  const G = { app: "openai", id: "gpt-capped" };
  // (turn 0's review must stay out while twelve turns end, each a hook
  // process: at this scale its answer's deadline would be 4.3 s)
  const deadlineWas = process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS;
  process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS = "600000";
  try {
    await everyOn(C, G);
    await end2(C, "turn 0");
    const out = await until(() => reviewsTo2(G)[0], 10000); // out: the rest wait for its answer
    for (let i = 1; i <= 12; i++) await end2(C, `turn ${i}`);
    // (once the last turn is in: the cap already holds at ten on the way there)
    const jobs = await until(() => {
      const j = state().auto[`claude:${C.id}`].jobs ?? [];
      return j.length === 10 && j.at(-1).lastMessage === "turn 12" && j;
    }, 8000);
    // turn 1 is next in line (held while turn 0's review is out), so turns 2
    // and 3, the oldest after it, went
    assert.deepEqual(jobs.map((j) => j.lastMessage), ["turn 1", "turn 4", "turn 5", "turn 6", "turn 7", "turn 8", "turn 9", "turn 10", "turn 11", "turn 12"]);
    assert.equal(notesFor2(C).filter((n) => /More than 10 of your turns were waiting/.test(n.text)).length, 1, "said once");
    // a retry put in line counts too (turn 0's review fails): still ten, the retry first
    process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS = "3000"; // it waits long enough to be seen
    try {
      const watched = await until(() => reviewsTo2(G)[0]?.watch?.clientId && reviewsTo2(G)[0], 8000);
      fake({ turns: { [watched.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "usage limit" } } } });
      const after = await until(() => {
        const j = state().auto[`claude:${C.id}`].jobs;
        return j?.[0]?.retry && j;
      }, 8000);
      assert.equal(after.length, 10, "still ten");
      assert.equal(after[0].retry, out.linkId, "the retry first in line");
    } finally {
      delete process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS;
      fake({});
    }
    await call("auto_set", { endpoint: C, on: false });
  } finally {
    if (deadlineWas === undefined) delete process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS;
    else process.env.AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS = deadlineWas;
  }
  console.log("24 waiting turns capped at ten, a retry put in line included: the oldest waiting go, the newest stay, one note");
}

// 25. two chats share one ChatGPT reviewer: each gets its turn reviewed (one
// out per chat), and one chat whose ChatGPT limits can't be read yet doesn't
// hold up a chat with a Claude reviewer
{
  const [A, B] = [{ app: "claude", id: "claude-share-a" }, { app: "claude", id: "claude-share-b" }];
  const G = { app: "openai", id: "gpt-shared" };
  await everyOn(A, G);
  await everyOn(B, G);
  await end2(A, "A's turn.");
  await end2(B, "B's turn.");
  await until(() => reviewsTo2(G).some((m) => /A's turn\./.test(m.text)) && reviewsTo2(G).some((m) => /B's turn\./.test(m.text)), 10000);
  for (const m of reviewsTo2(G).filter((x) => !x.answeredAt)) await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
  await call("auto_set", { endpoint: A, on: false });
  await call("auto_set", { endpoint: B, on: false });
  const Slow = { app: "claude", id: "claude-slow-limits" };
  const Quick = { app: "openai", id: "gpt-quick" };
  const R = { app: "claude", id: "claude-quick-reviewer" };
  fake({ hang: true }); // ChatGPT's limits never answer (each read gives up after 8 s)
  try {
    await everyOn(Slow, { app: "openai", id: "gpt-slow" });
    await end2(Slow, "Slow chat's turn.");
    await sleep(300);
    await everyOn(Quick, R);
    await end2(Quick, "Quick chat's turn.");
    await until(() => reviewsTo2(R)[0], 4000); // well before the slow read gives up
  } finally {
    fake({});
  }
  await call("auto_set", { endpoint: Slow, on: false });
  await call("auto_set", { endpoint: Quick, on: false });
  console.log("25 one ChatGPT reviewer for two chats: both reviewed; a chat stuck reading ChatGPT's limits doesn't hold up another chat");
}

// 26. a review the agent asked for itself in every-turn mode that gets no
// answer wakes it with how to ask again (a plain message's failure is a note)
{
  const C = { app: "claude", id: "claude-oneoff-fail" };
  const G = { app: "openai", id: "gpt-oneoff-fail" };
  await everyOn(C, G);
  const own = await call("link_create", { primary: C, advisor: { app: "openai", id: "gpt-plan-reviewer" }, request: "A plan.", plan: true });
  const m = await until(() => reqOf(own.id)?.watch?.clientId && reqOf(own.id));
  fake({ turns: { [m.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "boom" } } } });
  const wake = await until(() => state().messages.find((x) => x.kind === "failed" && x.about === m.id), 8000);
  assert.equal(wake.retry, own.id, "with how to ask again");
  fake({});
  await call("auto_set", { endpoint: C, on: false });
  console.log("26 a one-off review in every-turn mode that fails wakes the chat with its retry");
}

// 27. a turn whose review doesn't fit one message even without its changes’
// listing: it still goes, with what was asked and answered in full and as
// many paths as fit, the rest counted (never dropped silently, never cut)
{
  const C = { app: "claude", id: "claude-too-big" };
  const G = { app: "openai", id: "gpt-too-big" };
  const many = Array.from({ length: 200 }, (_, i) => path.join(work2, `${"long-folder-name-".repeat(10)}${i}`)); // over a message once listed
  await everyOn(C, G);
  await call("auto_set", { endpoint: C, on: true, extraPaths: many, paths: many.map((p) => ({ path: p, fp: null, head: null })) });
  await call("turn_start", { endpoint: C, turnId: "big1", prompt: "x".repeat(6000), user: true });
  await call("turn_end", { endpoint: C, turnId: "big1", lastMessage: "y".repeat(10000), cwd: work2, at: Date.now() });
  const m = await until(() => reviewsTo2(G).find((x) => /turn big1/.test(x.text)), 40000); // the full try reads 200 paths first
  const { REQUEST_ROOM } = await import("../src/request.mjs");
  assert.ok(m.text.length <= REQUEST_ROOM, "it fits one message");
  assert.ok(m.text.includes(`User's message:\n${"x".repeat(6000)}`) && m.text.includes(`Agent's final message:\n${"y".repeat(10000)}`), "what was asked and answered, in full");
  const listed = m.text.split("\n").filter((l) => l.startsWith(`- ${work2}`)).length;
  const rest = Number(m.text.match(/- … and (\d+) more tracked paths that don't fit one message: ask the requester for them \(bridge_send\)/)?.[1]);
  assert.ok(listed > 0 && listed + rest === 201, `every path listed or counted (${listed} + ${rest})`);
  await call("advise", { endpoint: G, requestId: m.id, decision: "approved" });
  await call("auto_set", { endpoint: C, on: false });
  console.log("27 too big even without its changes: still sent, asked and answered in full, the paths that fit listed and the rest counted");
}

// 28. two chats reviewing each other: woken with its own "changes requested"
// and the other's request together, a chat that answers the request in its
// fix turn still has that fix turn reviewed
{
  const A = { app: "claude", id: "claude-mutual-a" };
  const B = { app: "claude", id: "claude-mutual-b" };
  await everyOn(A, B);
  await everyOn(B, A);
  await end2(A, "A's first turn.");
  const toB = await until(() => reviewsTo2(B)[0], 10000);
  await call("advise", { endpoint: B, requestId: toB.id, decision: "changes_requested", blocking: [{ title: "Fix A." }] });
  // B's own turn, its review to A (B answered A's review in that turn: not reviewed itself)
  await end2(B, "B answered A.");
  await call("link_create", { primary: B, advisor: A, request: "B asks A.", everyTurn: false });
  const toA = await until(() => reviewsTo2(A).find((m) => /B asks A\./.test(m.text)), 10000);
  // A's fix turn: answers B's request too
  await call("advise", { endpoint: A, requestId: toA.id, decision: "approved" });
  await call("wake_ack", { ids: [state().messages.find((m) => m.kind === "review-result" && m.linkId === toB.linkId).id], at: Date.now() }); // A is woken with it
  await end2(A, "A fixed it, and answered B.");
  const fix = await until(() => reviewsTo2(B).find((m) => /A fixed it, and answered B\./.test(m.text)), 10000);
  assert.match(fix.text, new RegExp(`Round 2 of review ${toB.linkId}`), "the fix turn is reviewed, as the next round");
  await call("advise", { endpoint: B, requestId: fix.id, decision: "approved" });
  await call("auto_set", { endpoint: A, on: false });
  await call("auto_set", { endpoint: B, on: false });
  console.log("28 two chats reviewing each other: a fix turn that also answered the other's request is still reviewed, as the next round");
}

// 29. a server from before an update (lower protocol): nothing it asks for is
// done, and it is told to restart its app
{
  // a ping is answered (the doctor probes with protocol 0; an old server's keep-alive sees an owner), nothing else
  const script = `const b = await import(${JSON.stringify(brokerUrl)}); console.log("ping " + JSON.stringify(await b.call("ping"))); try { await b.call("status"); console.log("served"); } catch (e) { console.log(e.message); } process.exit(0);`;
  // (not execFileSync: this process is the owner, and has to answer it)
  const out = await new Promise((resolve, reject) =>
    execFile(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "20" }, encoding: "utf8", timeout: 20_000 }, (e, o) => (e ? reject(e) : resolve(o))),
  );
  assert.match(out, new RegExp(`^ping \\{"pid":\\d+,"protocol":${PROTOCOL}\\}$`, "m"), "a ping is answered");
  assert.match(out, new RegExp(`older version of agent-review-bridge \\(protocol 20\\) than the one running now \\(${PROTOCOL}\\), so nothing was done\\. Quit the app fully and open it again`));
  console.log("29 a server from before an update is refused, with a restart instruction");
}

// 30. a review sent again after an unavailable reviewer waits longer each
// time (backoff), not the same short wait
{
  const C = { app: "claude", id: "claude-backoff" };
  const G = { app: "openai", id: "gpt-backoff" };
  process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS = "250";
  try {
    await everyOn(C, G);
    await end2(C, "Backoff turn.");
    const waits = [];
    for (const n of [0, 1, 2]) {
      const m = await until(() => reviewsTo2(G)[n]?.watch?.clientId && reviewsTo2(G)[n], 15000);
      fake({ turns: { [m.watch.clientId]: { state: "failed", completedAt: 1, error: { message: "usage limit" } } } });
      const job = await until(() => state().auto[`claude:${C.id}`].jobs?.[0]?.waitUntil && state().auto[`claude:${C.id}`].jobs[0], 8000);
      waits.push(job.waitUntil - Date.now());
    }
    assert.ok(waits[1] > waits[0] + 100 && waits[2] > waits[1] + 200, `longer waits each time (${waits.map(Math.round).join(", ")} ms)`);
  } finally {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_RETRY_MS;
    fake({});
  }
  await call("auto_set", { endpoint: C, on: false });
  console.log("30 an unavailable reviewer: each retry waits longer");
}

// 31. a review of an earlier auto session that fails isn't sent again in the
// current one (a new owner over such state)
{
  const C = { app: "claude", id: "claude-old-session" };
  const G = { app: "openai", id: "gpt-old-session" };
  const t = Date.now() - 60_000;
  const turn = { endpoint: C, turnId: "t1", generation: 0, startedAt: null, at: t, prompt: "Old session.", lastMessage: "Done.", cwd: work2, base: null, snap: null, ends: null, tracked: [], endAt: t };
  const msg = { id: "m1", from: "claude", to: "openai", toEndpoint: G, kind: "review-request", linkId: "L1", text: "Old session's turn.", ts: t, readAt: t, dispatch: { state: "sent", at: t, clientId: "c-old-session", attempt: 1 }, watch: { clientId: "c-old-session", since: t, next: 0, checks: 1 } };
  const s0 = {
    seq: 1, linkSeq: 1, notes: [], endpoints: {}, messages: [msg],
    links: { L1: { id: "L1", mode: "review", everyTurn: true, active: true, createdAt: t, primary: C, advisor: G, advisories: [], round: 1, generation: 0, autoSince: 1, turn } },
    auto: { [`claude:${C.id}`]: { on: true, everyTurn: true, since: 2, reviewer: G, paths: {}, turns: 0, generation: 0, jobs: [] } },
  };
  const after = await ownerOver(s0, { turns: { "c-old-session": { state: "failed", completedAt: 1, error: { message: "usage limit" } } } });
  assert.equal(after.state.links.L1.active, false, "it failed");
  assert.deepEqual(after.state.auto[`claude:${C.id}`].jobs ?? [], [], "not queued again in the new session");
  assert.ok(!after.state.messages.some((x) => x.kind === "review-request" && x.id !== "m1"), "nor sent");
  console.log("31 a failed review from an earlier auto session isn't sent again in the current one");
}

// 32. a turn with two tracked paths whose end was checked for one only: the
// agent's own review of both doesn't cover it (the other is unknown)
{
  const C = { app: "claude", id: "claude-partial-ends" };
  const G = { app: "openai", id: "gpt-partial-ends" };
  const [A, B] = ["pa", "pb"].map((x) => {
    const d = path.join(work2, x);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "f.txt"), x);
    return d;
  });
  const { fingerprint } = await import("../src/git.mjs");
  const [fa, fb] = [fingerprint(A, { fresh: true }).hash, fingerprint(B, { fresh: true }).hash];
  await call("auto_set", { endpoint: C, on: true, everyTurn: true, reviewer: G, extraPaths: [B], paths: [A, B].map((p) => ({ path: p, fp: null, head: null })) });
  const at0 = Date.now();
  await call("turn_start", { endpoint: C, turnId: "pt1", prompt: "Change both.", user: true, at: at0 });
  await sleep(20);
  const own = await call("link_create", { primary: C, advisor: { app: "openai", id: "gpt-partial-own" }, request: "Mine, both paths.", reqPaths: [{ path: A, fp: fa, head: null }, { path: B, fp: fb, head: null }] });
  const end = Date.now();
  await call("turn_end", { endpoint: C, turnId: "pt1", lastMessage: "Changed both.", cwd: A, at: end, more: true });
  await call("turn_facts", { endpoint: C, at: end, snap: null, ends: { [A]: fa } }); // B not checked in time
  const r = await until(() => reviewsTo2(G).find((m) => /Changed both\./.test(m.text)), 10000);
  assert.ok(r, "reviewed: an unknown end isn't covered");
  await call("advise", { endpoint: G, requestId: r.id, decision: "approved" });
  await call("link_close", { linkId: own.id });
  await call("auto_set", { endpoint: C, on: false });
  console.log("32 two tracked paths, one end unknown: the turn is reviewed, not covered by the agent's own review");
}

// 33. auto mode off drops the turns waiting for their review: turned on
// again, none of them is sent
{
  const W = { app: "openai", id: "gpt-off-queue" };
  const R = { app: "claude", id: "claude-off-queue-reviewer" };
  await call("auto_set", { endpoint: W, on: true, everyTurn: true, paths: [{ path: work2, fp: null, head: null }] }); // no reviewer: they wait
  await end2(W, "Queued before off, 1.");
  await end2(W, "Queued before off, 2.");
  await until(() => state().auto[`openai:${W.id}`].jobs?.length === 2, 8000);
  await call("auto_set", { endpoint: W, on: false });
  assert.deepEqual(state().auto[`openai:${W.id}`].jobs, [], "dropped");
  await everyOn(W, R);
  await sleep(1500);
  assert.ok(!reviewsTo2(R).some((m) => /Queued before off/.test(m.text)), "none sent in the new session");
  await call("auto_set", { endpoint: W, on: false });
  console.log("33 auto mode off drops the waiting turns: none sent after it's on again");
}

// 34. state a newer version wrote: an older process doesn't take it over
// (no outbox file ingested, nothing dispatched, nothing saved) and says to
// restart its app
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-newer-"));
  try {
    const s0 = { seq: 1, messages: [], links: {}, linkSeq: 0, notes: [], endpoints: {}, auto: {}, protocol: 22 };
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(s0));
    fs.mkdirSync(path.join(d, "outbox"));
    fs.writeFileSync(path.join(d, "outbox", "1-1-aaaaaa.json"), JSON.stringify({ op: "notes_ack", args: { ids: [] } }));
    const before = fs.readFileSync(path.join(d, "state.json"), "utf8");
    const script = `const b = await import(${JSON.stringify(brokerUrl)}); try { await b.call("status"); console.log("owned"); } catch (e) { console.log(e.message); } process.exit(0);`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7476", AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "20" }, encoding: "utf8" });
    assert.match(out, /state was last written by a newer version of agent-review-bridge \(protocol 22\) than this app runs \(20\), so nothing was done\. Quit the app fully and open it again/);
    assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), before, "the state untouched");
    assert.ok(fs.existsSync(path.join(d, "outbox", "1-1-aaaaaa.json")), "its outbox untouched");
    assert.ok(!fs.existsSync(path.join(d, "events.jsonl")) || !fs.readFileSync(path.join(d, "events.jsonl"), "utf8").includes("broker-start"), "it never owned it");
    // the same version takes it over as before
    const same = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7476" }, encoding: "utf8" });
    assert.match(same, /owned/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
  console.log("34 state a newer version wrote: an older process takes nothing over (state, outbox untouched) and says to restart; the same version does");
}

// 35. a turn that ended while a review was out, before that review
// requested changes, isn't its fix: the turn after the rejection is, as the
// next round
{
  const C = { app: "claude", id: "claude-chain-order" };
  const G = { app: "openai", id: "gpt-chain-order" };
  await everyOn(C, G);
  await end2(C, "Turn A.");
  const a = await until(() => reviewsTo2(G).find((m) => /Turn A\./.test(m.text)), 10000);
  await end2(C, "Turn B, ended while A was out.");
  await until(() => state().auto[`claude:${C.id}`].jobs?.length === 1);
  await call("advise", { endpoint: G, requestId: a.id, decision: "changes_requested", blocking: [{ title: "Fix A." }] });
  const b = await until(() => reviewsTo2(G).find((m) => /Turn B, ended while A was out\./.test(m.text)), 10000);
  assert.doesNotMatch(b.text, /Round 2 of review/, "B isn't A's fix");
  assert.equal(state().auto[`claude:${C.id}`].chain?.linkId, a.linkId, "the loop still waits for A's fix");
  await call("advise", { endpoint: G, requestId: b.id, decision: "approved" });
  await call("wake_ack", { ids: [state().messages.find((m) => m.kind === "review-result" && m.linkId === a.linkId).id], at: Date.now() }); // C is woken with it
  await end2(C, "Fixed A.");
  const fix = await until(() => reviewsTo2(G).find((m) => /Fixed A\./.test(m.text)), 10000);
  assert.match(fix.text, new RegExp(`Round 2 of review ${a.linkId}: this turn answers your changes requested in ${a.linkId}`));
  await call("advise", { endpoint: G, requestId: fix.id, decision: "approved" });
  await call("auto_set", { endpoint: C, on: false });
  console.log("35 a turn that ended before the rejection isn't the fix; the turn after it is, as the next round");
}

// 36. a Claude reviewer whose turn ends without answering a turn's review
// (or is stopped, so no Stop runs, and stays silent past the deadline): no
// answer is coming, the review is sent again, so the next turn's review
// isn't held behind it for good
{
  const W = { app: "openai", id: "gpt-silent-reviewee" };
  const R = { app: "claude", id: "claude-silent-reviewer" };
  await everyOn(W, R);
  await end2(W, "Reviewed by a silent chat.");
  const first = await until(() => reviewsTo2(R)[0], 10000);
  await call("wake_ack", { ids: [first.id], at: Date.now() }); // its listener woke it
  await call("turn_ok", { endpoint: R, at: Date.now() + 5 }); // its turn ended, no answer
  const again = await until(() => reviewsTo2(R)[1], 10000);
  assert.match(again.text, new RegExp(`Retry of round 1 of review ${first.linkId}: the previous attempt \\(${first.linkId}\\) got no answer`));
  assert.ok(notesFor2(W).some((n) => /the reviewer's turn ended without an answer[\s\S]*it is sent again/.test(n.text)), "told, as a note");
  // stopped by the user mid-turn: woken, never ended; past the deadline it goes again too
  await call("wake_ack", { ids: [again.id], at: Date.now() });
  const third = await until(() => reviewsTo2(R)[2], 10000); // the deadline is about 4 s on this test's clock
  assert.match(third.text, /Retry of round 1 of review/);
  // (one note per turn while it is sent again: the reason is in the log)
  const events = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.op === "failed" && e.id === again.id && /woken with it and gave no answer within/.test(e.why)), "failed for the deadline");
  await call("auto_set", { endpoint: W, on: false });
  console.log("36 a Claude reviewer's turn that ends (or is stopped) without answering a turn's review: sent again, said in a note; nothing held for good");
}

// 37. the next turn held behind an unanswered review for a while: said once,
// naming that review
{
  const C = { app: "claude", id: "claude-held" };
  const G = { app: "openai", id: "gpt-held" };
  await everyOn(C, G);
  await end2(C, "First, unanswered for a while.");
  const out = await until(() => reviewsTo2(G)[0], 10000);
  await sleep(300); // longer than the "a while" of this test's clock
  await end2(C, "Second, held.");
  await until(() => notesFor2(C).some((n) => new RegExp(`your reviewer hasn't answered review ${out.linkId} yet`).test(n.text)), 8000);
  await call("notes_ack", { ids: notesFor2(C).map((n) => n.id) }); // shown with a prompt
  await end2(C, "Third, held too.");
  await sleep(500);
  assert.ok(!notesFor2(C).some((n) => /hasn't answered review/.test(n.text)), "once per review, not with every prompt");
  await call("advise", { endpoint: G, requestId: out.id, decision: "approved" });
  await until(() => reviewsTo2(G).some((m) => /Second, held\./.test(m.text)), 10000);
  await call("auto_set", { endpoint: C, on: false });
  // a Claude reviewer that read the request, then was stopped (not listening
  // any more, no Stop): told the same way, not left silent
  const W = { app: "openai", id: "gpt-held-by-claude" };
  const R = { app: "claude", id: "claude-held-stopped" };
  await everyOn(W, R);
  await end2(W, "Read, then stopped.");
  const read = await until(() => reviewsTo2(R)[0], 10000);
  await call("wake_ack", { ids: [read.id], at: Date.now() }); // woken with it (read); no listener now
  await sleep(300);
  await end2(W, "Waits behind it.");
  await until(() => notesFor2(W).some((n) => new RegExp(`your reviewer hasn't answered review ${read.linkId} yet`).test(n.text)), 8000);
  await call("auto_set", { endpoint: W, on: false });
  console.log("37 a turn held behind an unanswered review: one note naming it (also for a Claude reviewer that read it and was stopped), once per review; it goes once that review is answered");
}

// 38. two chats reviewing each other: A's turn that reviews B, ending after
// B rejected A's earlier turn but before that reached A, isn't A's fix (and,
// answering a review, isn't reviewed itself); the turn after A is woken with
// the rejection is, as the next round
{
  const A = { app: "claude", id: "claude-mutual-order-a" };
  const B = { app: "claude", id: "claude-mutual-order-b" };
  await everyOn(A, B);
  await everyOn(B, A);
  await end2(A, "A's turn.");
  const toB = await until(() => reviewsTo2(B)[0], 10000);
  // B asks A for a review; A takes it up (woken with it, not with B's verdict)
  await call("link_create", { primary: B, advisor: A, request: "B asks A for a review." });
  const toA = await until(() => reviewsTo2(A).find((m) => /B asks A for a review\./.test(m.text)), 10000);
  await call("wake_ack", { ids: [toA.id], at: Date.now() });
  // meanwhile B rejects A's turn (the result waits: A's listener isn't up)
  await call("advise", { endpoint: B, requestId: toB.id, decision: "changes_requested", blocking: [{ title: "Fix A." }] });
  const result = state().messages.find((m) => m.kind === "review-result" && m.linkId === toB.linkId);
  await call("advise", { endpoint: A, requestId: toA.id, decision: "approved" });
  const reviewsBefore = reviewsTo2(B).length;
  await end2(A, "A reviewed B.");
  await sleep(800);
  assert.equal(reviewsTo2(B).length, reviewsBefore, "the turn that reviewed B isn't reviewed itself, nor taken for the fix");
  assert.equal(state().auto[`claude:${A.id}`].chain?.linkId, toB.linkId, "the loop still waits for A's fix");
  // A is woken with the rejection; its next turn is the fix
  await call("wake_ack", { ids: [result.id], at: Date.now() });
  await end2(A, "A fixed it.");
  const fix = await until(() => reviewsTo2(B).find((m) => /A fixed it\./.test(m.text)), 10000);
  assert.match(fix.text, new RegExp(`Round 2 of review ${toB.linkId}`));
  await call("advise", { endpoint: B, requestId: fix.id, decision: "approved" });
  await call("auto_set", { endpoint: A, on: false });
  await call("auto_set", { endpoint: B, on: false });
  console.log("38 a turn ending before the rejection reached the chat isn't its fix; the turn after it is, as the next round");
}

// 39. a ChatGPT working chat whose owner takes in the fix turn's prompt and
// its Stop together, late (they carry the hooks' own times): the turn that
// ran the "changes requested" is still its fix, as the next round, even when
// it also answered a review for another chat; a turn that ended before it
// ran isn't
{
  const W = { app: "openai", id: "gpt-late-owner" };
  const R = { app: "claude", id: "claude-late-owner-reviewer" };
  const P = { app: "claude", id: "claude-late-owner-peer" };
  const { inlineText } = await import("../src/broker.mjs");
  await everyOn(W, R);
  await end2(W, "W's turn.");
  const r1 = await until(() => reviewsTo2(R)[0], 10000);
  await call("advise", { endpoint: R, requestId: r1.id, decision: "changes_requested", blocking: [{ title: "Fix W." }] });
  const result = await until(() => state().messages.find((m) => m.kind === "review-result" && m.linkId === r1.linkId && m.dispatch?.state === "sent"), 8000);
  // a peer's review W answers within the same fix turn
  const peer = await call("link_create", { primary: P, advisor: W, request: "P asks W." });
  const toW = await until(() => state().messages.find((m) => m.linkId === peer.id && m.kind === "review-request"));
  // the hooks ran at t1 (prompt: the result) and t2 (Stop), the owner takes both in now, later
  const t1 = Date.now() - 4000;
  const t2 = Date.now() - 2000;
  await call("advise", { endpoint: W, requestId: toW.id, decision: "approved" });
  await call("turn_start", { endpoint: W, turnId: "late1", prompt: inlineText(result), user: true, at: t1 });
  await call("turn_end", { endpoint: W, turnId: "late1", lastMessage: "Fixed W, and answered P.", cwd: work2, at: t2 });
  const fix = await until(() => reviewsTo2(R).find((m) => /Fixed W, and answered P\./.test(m.text)), 10000);
  assert.match(fix.text, new RegExp(`Round 2 of review ${r1.linkId}: this turn answers your changes requested in ${r1.linkId}`), "the fix, as the next round");
  assert.equal(state().messages.find((m) => m.id === result.id).promptMatched, t1, "had at the prompt hook's time");
  await call("advise", { endpoint: R, requestId: fix.id, decision: "approved" });
  await call("auto_set", { endpoint: W, on: false });
  console.log("39 a late owner takes in the fix turn's prompt and Stop together: still the fix, as the next round, though it also answered a peer");
}

// 40-44: what Tolga's second review of PR #25 asked for.
// an owner of its own over a state file and outbox files (a takeover), with
// the state written normally
async function ownerWith({ state: stateObj, pending, outbox = {}, prepare, env: extraEnv = {} }, ms, then = "") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-takeover-"));
  try {
    if (stateObj) fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(stateObj));
    if (pending) fs.writeFileSync(path.join(d, "state.json.pending"), JSON.stringify(pending));
    prepare?.(d);
    fs.mkdirSync(path.join(d, "outbox"));
    for (const [name, body] of Object.entries(outbox)) fs.writeFileSync(path.join(d, "outbox", name), body);
    // (no deadline within the time it runs: a review it sends isn't sent again)
    const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7481", AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "600000" };
    delete env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
    delete env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL;
    Object.assign(env, extraEnv);
    const script = `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); await new Promise((r) => setTimeout(r, ${ms})); ${then} process.exit(0);`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
    const events = fs.existsSync(path.join(d, "events.jsonl")) ? fs.readFileSync(path.join(d, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const read = (f) => (fs.existsSync(path.join(d, f)) ? JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) : null);
    const pendingNow = fs.existsSync(path.join(d, "state.json.pending")) && fs.statSync(path.join(d, "state.json.pending")).isFile() ? read("state.json.pending") : null;
    return { state: read("state.json"), pending: pendingNow, events, outbox: fs.readdirSync(path.join(d, "outbox")), files: fs.readdirSync(d), out };
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

// 40. a review request still waiting on an open link is kept, whatever its
// age; a turn's review whose request is gone (an older version dropped it by
// age) doesn't hold the next ones for good
{
  const W = { app: "openai", id: "gpt-pruned" };
  const R = { app: "claude", id: "claude-pruned" };
  await everyOn(W, R);
  await end2(W, "Waits on a closed reviewer.");
  const first = await until(() => reviewsTo2(R)[0], 10000);
  await end2(W, "The next turn.");
  await until(() => (state().auto[`openai:${W.id}`].jobs ?? []).some((j) => j.lastMessage === "The next turn."), 10000);
  const aged = state();
  aged.messages.find((m) => m.id === first.id).ts = Date.now() - 8 * 24 * 3600_000;
  const kept = await ownerOver(aged, null, 4000);
  assert.ok(kept.state.messages.some((m) => m.id === first.id), "a week-old request on an open link is kept");
  assert.equal(kept.state.messages.filter((m) => m.kind === "review-request" && m.toEndpoint.id === R.id).length, 1, "the next turn still waits behind it");
  const lost = state();
  lost.messages = lost.messages.filter((m) => m.id !== first.id);
  const after = await ownerOver(lost, null, 6000);
  assert.equal(after.state.links[first.linkId].active, false, "the review whose request is gone is closed");
  assert.ok(after.state.notes.some((n) => n.to.id === W.id && /can no longer be answered/.test(n.text)), "the chat is told");
  assert.ok(after.state.messages.some((m) => m.kind === "review-request" && m.toEndpoint.id === R.id && /The next turn\./.test(m.text)), "the next turn's review goes");
  await call("auto_set", { endpoint: W, on: false });
  console.log("40 a waiting review request is kept past a week; one whose request is gone is closed, said, and the next turn's review goes");
}

// 41. a state.json that can't be replaced (Windows refuses while another
// process has it open): tried again for about a second; then the state is
// kept exactly as it is beside it (state.json.pending), which a new owner
// takes (the later saveSeq, whatever the clock), while nothing is sent and
// the hooks act on nothing until state.json is written; with neither
// writable, nothing an app asks for is taken on, and the outbox waits
{
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_RETRY_MS = "1";
  const pendingFile = path.join(dir, "state.json.pending");
  const pendingNow = () => (fs.existsSync(pendingFile) ? JSON.parse(fs.readFileSync(pendingFile, "utf8")) : null);
  const outbox = () => fs.readdirSync(path.join(dir, "outbox")).filter((f) => f.endsWith(".json"));
  const recover = async () => {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL;
    await until(() => !fs.existsSync(pendingFile) && outbox().length === 0, 15000);
  };
  const X = { app: "claude", id: "claude-save" };
  const rev = state().autoRev?.[`claude:${X.id}`] ?? 0;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "5";
  await call("auto_set", { endpoint: X, on: false });
  assert.equal(state().autoRev[`claude:${X.id}`], rev + 1, "a few refusals: saved within the retries");
  assert.equal(pendingNow(), null);

  // state.json refused, the image beside it kept: what an app was told stands
  const W = { app: "claude", id: "claude-save-worker" };
  const G = { app: "openai", id: "gpt-save-reviewer" };
  const P = { app: "openai", id: "gpt-save-asker" };
  await everyOn(W, G);
  const sends = () => delivered2().filter((e) => e.threadId === G.id).length;
  const sent0 = sends();
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  const coded = await call("link_create", { primary: P, request: "Join me later." });
  assert.match(coded.joinCode, /^[0-9a-f]{6}$/, "answered");
  assert.ok(!state().links[coded.id] && pendingNow()?.links?.[coded.id], "kept beside state.json, not in it");
  await end2(W, "Saved later.");
  await until(() => outbox().length === 0, 8000);
  await sleep(1000);
  assert.equal(sends(), sent0, "nothing sent before state.json is written");
  assert.ok(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").includes('"kept":"pending"'), "logged");
  // the owner lost now: a new one takes the later image; the code it
  // answered joins there, and the turn's review goes once
  const R = { app: "claude", id: "claude-save-joiner" };
  const taken = await ownerWith({ state: state(), pending: pendingNow() }, 6000, `console.log(JSON.stringify(await b.call("link_join", { code: ${JSON.stringify(coded.joinCode)}, endpoint: ${JSON.stringify(R)} })));`);
  assert.match(taken.out, new RegExp(`"${coded.id}"`), "the code it was given joins on the new owner");
  assert.equal(taken.events.filter((e) => e.op === "fake-codex-deliver" && e.threadId === G.id).length, 1, "the turn's review sent once by the new owner");
  assert.equal(taken.pending, null, "its state.json written, the image beside it gone");
  // this owner, once state.json can be written: kept, then sent once
  await recover();
  assert.ok(state().links[coded.id], "in state.json now");
  await until(() => sends() === sent0 + 1, 10000);
  await sleep(800);
  assert.equal(sends(), sent0 + 1, "sent once");
  await call("link_close", { linkId: coded.id });

  // which image counts: the later saveSeq, in the same millisecond and with a
  // clock set back too; one state.json has caught up with goes
  const base = state();
  const img = (marker, saveSeq, savedAt) => ({ ...base, marker, saveSeq, savedAt });
  for (const [why, main, pend, wins] of [
    ["the same millisecond, the image beside it later", img("main", 10, 5000), img("pending", 11, 5000), "pending"],
    ["a recovered save, lost before its cleanup", img("main", 12, 5000), img("pending", 11, 5000), "main"],
    ["a clock set back", img("main", 10, 9000), img("pending", 11, 1000), "pending"],
  ]) {
    const o = await ownerWith({ state: main, pending: pend }, 300);
    assert.equal(o.state.marker, wins, why);
    assert.equal(o.pending, null, `${why}: the image beside state.json gone`);
  }
  // one that's there but can't be read when an owner takes over: never taken
  // for gone (moved aside, kept, said), and the hooks don't wait on it
  const unread = await ownerWith({ state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")) }, 300);
  assert.ok(!unread.files.includes("state.json.pending"), "not left where the hooks would wait on it");
  assert.ok(unread.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)), "kept aside");
  assert.ok(unread.events.some((e) => e.op === "pending-unreadable" && e.kept), "said");
  // ... one that can't be moved aside at first either, while state.json stays
  // refused: nothing is kept (a change is refused, or said may be lost), and
  // the move is tried again on later ticks; once it's moved aside, the state
  // is kept beside state.json again, and what's to send waits for state.json
  const U1 = { app: "openai", id: "gpt-unread-first" };
  const U2 = { app: "openai", id: "gpt-unread-second" };
  const later = await ownerWith(
    { state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")), env: { AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL: "always", AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL: "1000" } },
    300,
    `const fs = await import("node:fs"); const d = process.env.AGENT_REVIEW_BRIDGE_DIR; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
     const image = () => { try { return JSON.parse(fs.readFileSync(d + "/state.json.pending", "utf8")); } catch { return null; } };
     const sent = () => fs.readFileSync(d + "/events.jsonl", "utf8").split("\\n").filter((l) => l.includes('"fake-codex-deliver"') && l.includes("gpt-unread-")).length;
     let first = "answered"; try { await b.call("link_create", { primary: ${JSON.stringify(X)}, advisor: ${JSON.stringify(U1)}, request: "Asked while nothing could be kept." }); } catch (e) { first = e.message; }
     await wait(2500);
     const stillThere = fs.statSync(d + "/state.json.pending").isDirectory();
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL;
     await wait(2500);
     const afterTick = { files: fs.readdirSync(d), kept: !!image() };
     const second = await b.call("link_create", { primary: ${JSON.stringify(X)}, advisor: ${JSON.stringify(U2)}, request: "Asked once it could be kept again." });
     await wait(1500);
     const keptSecond = !!image()?.links?.[second.id];
     const sentBefore = sent();
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
     await wait(3000);
     console.log(JSON.stringify({ first, stillThere, afterTick, keptSecond, sentBefore }));`,
  );
  const lr = JSON.parse(later.out.trim().split("\n").pop());
  assert.match(lr.first, /nothing was done|may be lost/, "nothing could be kept");
  assert.ok(lr.stillThere, "never written over while it can't be moved");
  assert.ok(lr.afterTick.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)), "moved aside on a later tick, with state.json still refused");
  assert.ok(lr.afterTick.kept, "then the state is kept beside state.json again");
  assert.ok(lr.keptSecond, "a later change is kept there too");
  assert.equal(lr.sentBefore, 0, "nothing sent before state.json is written");
  assert.ok(later.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)) && !later.files.includes("state.json.pending"), "kept aside; the image beside state.json gone once it's written");
  const savedAt = later.events.findIndex((e) => e.op === "saved-again");
  const ours = (e) => e.op === "fake-codex-deliver" && [U1.id, U2.id].includes(e.threadId);
  const sentAt = later.events.map((e, i) => (ours(e) ? i : -1)).filter((i) => i >= 0);
  const sentTo = (id) => later.events.filter((e) => ours(e) && e.threadId === id).length;
  assert.equal(sentTo(U2.id), 1, "sent once state.json is written");
  assert.equal(sentTo(U1.id), /may be lost/.test(lr.first) ? 1 : 0, "the first change too, once, only if it was taken on");
  assert.ok(savedAt >= 0 && sentAt.every((i) => i > savedAt), "sent after state.json was written, not before");
  // ... and one removed by hand before it could be moved: nothing is left to
  // keep, so the state is kept beside state.json again
  const gone = await ownerWith(
    { state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")), env: { AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL: "1000" } },
    300,
    `const fs = await import("node:fs"); fs.rmSync(process.env.AGENT_REVIEW_BRIDGE_DIR + "/state.json.pending", { recursive: true });
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL; process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
     console.log(JSON.stringify(await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Kept after all." })));`,
  );
  assert.ok(gone.pending?.links?.[JSON.parse(gone.out.trim().split("\n").pop()).id], "kept beside state.json");
  // a file that can't be read for now when an owner takes over (in use, or
  // no access) may hold the latest state: nothing is taken on, sent or
  // watched from an older one until it can be read; then the newer image
  // counts, and what waited (the outbox) goes
  const newerImg = { ...img("pending", 20, 5000), notes: [...(base.notes ?? []), { id: "n-busy", to: { app: "claude", id: "claude-busy" }, text: "Only in the newer image.", at: Date.now() }] };
  const busy = await ownerWith(
    { state: img("main", 10, 5000), pending: newerImg, outbox: { "1-busy.json": JSON.stringify({ op: "notes_ack", args: { ids: ["n-busy"] } }) }, env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: "state.json.pending" } },
    300,
    `const fs = await import("node:fs"); const d = process.env.AGENT_REVIEW_BRIDGE_DIR; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
     const during = { status: (await b.call("status")).stateUnread ?? null, files: fs.readdirSync(d), marker: JSON.parse(fs.readFileSync(d + "/state.json", "utf8")).marker };
     try { await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "While it can't be read." }); during.change = "taken"; } catch (e) { during.change = e.message; }
     try { during.read = (await b.call("read_chat_allowed", { endpoint: { app: "openai", id: "gpt-reviewer-only-in-newer" } })).allowed; } catch (e) { during.read = e.message; }
     await wait(1500);
     during.outbox = fs.readdirSync(d + "/outbox");
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
     await wait(2500);
     const after = { status: (await b.call("status")).stateUnread ?? null, change: (await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Once it's read." })).id };
     console.log(JSON.stringify({ during, after }));`,
  );
  const br = JSON.parse(busy.out.trim().split("\n").pop());
  assert.equal(br.during.status?.file, "state.json.pending", "bridge_status says which can't be read");
  assert.match(br.during.change, /can't read its saved state/, "nothing taken on from the older state");
  assert.match(String(br.during.read), /can't read its saved state/, "nor whether a chat may be read decided from it");
  assert.equal(br.during.marker, "main", "state.json not written from the older state");
  assert.ok(br.during.files.includes("state.json.pending") && !br.during.files.some((f) => /unread/.test(f)), "the image in use isn't moved aside");
  assert.deepEqual(br.during.outbox, ["1-busy.json"], "the outbox waits");
  assert.equal(br.after.status, null, "read once it can be");
  assert.equal(busy.state.marker, "pending", "the newer image counts, written to state.json");
  assert.ok(busy.state.notes.find((n) => n.id === "n-busy")?.deliveredAt, "then the outbox goes, on the newer state");
  assert.equal(busy.pending, null, "the image beside state.json gone");
  assert.ok(busy.state.links[br.after.change], "changes taken on again");
  assert.ok(busy.events.some((e) => e.op === "state-unread") && busy.events.some((e) => e.op === "state-read"), "said");
  // ... state.json itself: nothing from an empty state either
  const mainBusy = await ownerWith(
    { state: img("main", 10, 5000), env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: "state.json" } },
    300,
    `let change; try { await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "While state.json can't be read." }); change = "taken"; } catch (e) { change = e.message; }
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
     await new Promise((r) => setTimeout(r, 2500));
     console.log(JSON.stringify({ change, after: (await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Once it's read." })).id }));`,
  );
  const mb = JSON.parse(mainBusy.out.trim().split("\n").pop());
  assert.match(mb.change, /can't read its saved state/);
  assert.equal(mainBusy.state.marker, "main", "state.json kept: nothing written from an empty state");
  assert.ok(mainBusy.state.links[mb.after] && Object.keys(base.links).filter((id) => base.links[id].active).every((id) => mainBusy.state.links[id]), "its links all there, and the change made once it's read");
  // ... and one a newer version wrote, found once it can be read: not taken
  // over and nothing of it touched (the files and the outbox as they were,
  // nothing sent), and said as when a process starts on it
  for (const files of [
    { state: img("main", 10, 5000), pending: { ...img("pending", 20, 5000), protocol: base.protocol + 1 } },
    { state: { ...img("main", 10, 5000), protocol: base.protocol + 1 } },
  ]) {
    const name = files.pending ? "state.json.pending" : "state.json";
    const o = await ownerWith(
      { ...files, outbox: { "1-newer.json": JSON.stringify({ op: "notes_ack", args: { ids: [] } }) }, env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: name } },
      300,
      `delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
       await new Promise((r) => setTimeout(r, 2500));
       let after; try { await b.call("status"); after = "answered"; } catch (e) { after = e.message; }
       console.log(JSON.stringify({ after }));`,
    );
    const after = JSON.parse(o.out.trim().split("\n").pop()).after;
    assert.match(after, new RegExp(`newer version of agent-review-bridge \\(protocol ${base.protocol + 1}\\)`), `${name}: said`);
    assert.deepEqual(o.state, files.state, `${name}: state.json as it was`);
    assert.deepEqual(o.pending, files.pending ?? null, `${name}: the image beside it as it was`);
    assert.deepEqual(o.outbox, ["1-newer.json"], `${name}: the outbox as it was`);
    assert.ok(o.events.some((e) => e.op === "state-newer") && o.events.some((e) => e.op === "broker-step-down"), `${name}: not taken over`);
    assert.ok(!o.events.some((e) => ["fake-codex-deliver", "saved-again", "save-failed", "pending-unreadable", "outbox-error"].includes(e.op)), `${name}: nothing sent or written`);
  }
  // a second process that starts while this owner holds the port reads,
  // loses the port and is served: it touches neither file
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("auto_set", { endpoint: X, on: false });
  const mainBefore = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  const seqBefore = pendingNow().saveSeq;
  await new Promise((resolve, reject) =>
    execFile(process.execPath, ["--input-type=module", "-e", `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("ping"); process.exit(0);`], { env: process.env, timeout: 20_000 }, (e) => (e ? reject(e) : resolve())),
  );
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), mainBefore, "state.json untouched");
  assert.ok(pendingNow()?.saveSeq >= seqBefore, "the newer image beside it still there");
  await recover();

  // the change saved, its delivery's own save refused: nothing sent, the
  // delivery record as it was; sent once state.json is written
  const D = { app: "openai", id: "gpt-save-dispatch" };
  const sendsD = () => delivered2().filter((e) => e.threadId === D.id).length;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "after:1:always";
  const dl = await call("link_create", { primary: X, advisor: D, request: "Deliver after the save." });
  await sleep(800);
  assert.equal(sendsD(), 0, "nothing sent while its delivery's save is refused");
  await recover();
  await until(() => sendsD() === 1, 8000);
  await sleep(500);
  assert.equal(sendsD(), 1, "sent once");
  assert.equal(state().messages.find((m) => m.linkId === dl.id).dispatch.attempt, 1, "its first delivery record was put back: this is still its first attempt");
  await call("link_close", { linkId: dl.id });

  // the hooks act on nothing they'd read from a state.json that may be
  // behind: a request taken back meanwhile doesn't wake its Claude reviewer,
  // and the key-moments Stop check stays quiet; once state.json is written,
  // what is still to deliver wakes it once, and the check is back
  const RV = { app: "claude", id: "claude-save-listener" };
  const A = await call("link_create", { primary: P, advisor: RV, request: "Taken back." });
  await call("link_create", { primary: P, advisor: RV, request: "Still wanted." });
  const K = { app: "claude", id: "claude-save-check" };
  const kdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-savecheck-"));
  fs.writeFileSync(path.join(kdir, "a.txt"), "changed");
  await call("auto_set", { endpoint: K, on: true, reviewer: G, paths: [{ path: kdir, fp: "approved-before", head: null }] });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("link_close", { linkId: A.id });
  assert.ok(fs.existsSync(pendingFile));
  process.env.AGENT_REVIEW_BRIDGE_TEST_BEAT_MS = "200";
  const poll = await runHook("claude", "listen", { session_id: RV.id }, { killAfter: 2500 });
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_BEAT_MS;
  assert.notEqual(poll.code, 2, "no wake from a state.json that may be behind");
  const beat = JSON.parse(fs.readFileSync(path.join(dir, "listeners", `claude-${RV.id}.json`), "utf8"));
  assert.ok(beat.beat - beat.startedAt >= 1000, `still said it was alive while it waited (${beat.beat - beat.startedAt} ms)`);
  const quiet = await runHook("claude", "stop", { session_id: K.id, cwd: kdir });
  assert.doesNotMatch(quiet.out, /"decision":"block"/, "no Stop check either");
  // state.json written again, the image beside it not removable at first,
  // and nothing else changes: it goes on a later tick, and the listener,
  // which waited all along, then wakes once with what is still to deliver
  const listening = runHook("claude", "listen", { session_id: RV.id }, { killAfter: 15000 });
  await sleep(1200);
  process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL = "1";
  await recover();
  const woke = await listening;
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL;
  assert.equal(woke.code, 2);
  assert.match(woke.err, /Still wanted\./);
  assert.doesNotMatch(woke.err, /Taken back\./, "the request taken back isn't woken");
  assert.match((await runHook("claude", "stop", { session_id: K.id, cwd: kdir })).out, /"decision":"block"/, "the Stop check is back");
  await call("auto_set", { endpoint: K, on: false });
  fs.rmSync(kdir, { recursive: true, force: true });

  // a key-moments chat while state.json may be behind (another chat's change
  // put the image beside it): auto mode's words are held, never the
  // every-turn ones; the user's rules still go; back once it's written
  const KM = { app: "claude", id: "claude-save-key-moments" };
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-cfg-"));
  fs.writeFileSync(path.join(cfg, "rules.md"), "Never commit without asking me.\n");
  const cfgBefore = process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
  process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = cfg;
  await call("auto_set", { endpoint: KM, on: true, reviewer: G, paths: [{ path: work2, fp: null, head: null }] });
  const promptOf = async () => (await runHook("claude", "prompt", { session_id: KM.id, cwd: work2, prompt: "Next step.", prompt_id: `km-${Date.now()}` })).out;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("auto_set", { endpoint: X, on: false });
  assert.ok(fs.existsSync(pendingFile));
  const held = await promptOf();
  assert.doesNotMatch(held, /reviewing every turn/, "never the every-turn words");
  assert.doesNotMatch(held, /Auto mode is on: get the reviewer's approval/, "auto mode's words held");
  assert.match(held, /Never commit without asking me\./, "the user's rules still go");
  const startOf = async () => (await runHook("claude", "start", { session_id: KM.id, source: "resume" })).out;
  assert.doesNotMatch(await startOf(), /Auto mode is on/, "nor at a session's start");
  // a chat whose auto mode only the image beside state.json has: its
  // listener doesn't take the older state.json's "not linked" for good
  const NW = { app: "claude", id: "claude-save-new-chat" };
  const NR = { app: "openai", id: "gpt-save-new-reviewer" };
  await call("auto_set", { endpoint: NW, on: true, reviewer: NR, paths: [{ path: work2, fp: null, head: null }] });
  assert.ok(!state().auto?.[`claude:${NW.id}`]?.on, "only beside state.json");
  const newListener = runHook("claude", "listen", { session_id: NW.id }, { killAfter: 15000 });
  await sleep(1200);
  await recover();
  assert.match(await promptOf(), /Auto mode is on: get the reviewer's approval/, "back once state.json is written");
  assert.match(await startOf(), /Auto mode is on/, "at a session's start too");
  await call("send", { endpoint: NR, text: "Hello, new chat.", channel: true, to: NW });
  const wokeNew = await newListener;
  assert.equal(wokeNew.code, 2, "it listened all along: woken once state.json is written, without a new turn");
  assert.match(wokeNew.err, /Hello, new chat\./);
  await call("auto_set", { endpoint: NW, on: false });
  await call("auto_set", { endpoint: KM, on: false });
  if (cfgBefore === undefined) delete process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
  else process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = cfgBefore;
  fs.rmSync(cfg, { recursive: true, force: true });

  // every turn turned on (from nothing, or from key moments) while only the
  // image beside state.json has it: the hooks write the turn down all the
  // same, and it's reviewed once state.json is written; turned off that way,
  // the broker leaves the turn alone
  const reviewsOf = (text) => delivered2().filter((e) => e.threadId === G.id && e.text.includes(text)).length;
  const turn = async (who, text) => {
    await runHook("claude", "prompt", { session_id: who.id, cwd: work2, prompt: `Ask ${text}`, prompt_id: text });
    await runHook("claude", "stop", { session_id: who.id, cwd: work2, prompt_id: text, last_assistant_message: text });
    await until(() => outbox().length === 0, 8000);
  };
  const E1 = { app: "claude", id: "claude-save-every-new" };
  const E2 = { app: "claude", id: "claude-save-every-switch" };
  const E3 = { app: "claude", id: "claude-save-every-off" };
  await call("auto_set", { endpoint: E2, on: true, reviewer: G, paths: [{ path: work2, fp: null, head: null }] });
  await everyOn(E3, G);
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await everyOn(E1, G);
  await call("auto_set", { endpoint: E2, on: true, everyTurn: true });
  await call("auto_set", { endpoint: E3, on: false });
  assert.ok(!state().auto?.[`claude:${E1.id}`]?.on && !state().auto[`claude:${E2.id}`].everyTurn && state().auto[`claude:${E3.id}`].on, "state.json behind on all three");
  await turn(E1, "Turned on behind.");
  await turn(E2, "Switched behind.");
  await turn(E3, "Turned off behind.");
  await recover();
  await until(() => reviewsOf("Turned on behind.") === 1 && reviewsOf("Switched behind.") === 1, 15000);
  await sleep(1500);
  assert.deepEqual([reviewsOf("Turned on behind."), reviewsOf("Switched behind."), reviewsOf("Turned off behind.")], [1, 1, 0], "each reviewed once; the one turned off not at all");
  for (const e of [E1, E2]) await call("auto_set", { endpoint: e, on: false });

  // neither writable, and the first thing asked is a receive: it's undone and
  // refused, so what it took stays unread, here and in state.json (neither
  // lost nor handed over twice): a listener started meanwhile hands it over
  // once, and a receive afterwards doesn't again
  const Q = { app: "claude", id: "claude-save-receive" };
  const lq = await call("link_create", { primary: P, advisor: Q, request: "Read me once." });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  await assert.rejects(call("receive", { side: "claude", endpoint: Q }), /nothing was done/, "refused: nothing it took is handed over");
  assert.ok(!fs.existsSync(pendingFile) && !reqOf(lq.id).readAt, "unread in state.json, with nothing beside it");
  const heard = await runHook("claude", "listen", { session_id: Q.id }, { killAfter: 8000 });
  assert.equal(heard.code, 2, "a listener started meanwhile wakes it");
  assert.match(heard.err, /Read me once\./);
  await recover();
  await until(() => reqOf(lq.id)?.readAt, 8000);
  assert.ok(!(await call("receive", { side: "claude", endpoint: Q })).messages.some((x) => x.linkId === lq.id), "not handed over a second time");
  await call("link_close", { linkId: lq.id });
  // ... and without a listener: undone here too, so a receive once it can be
  // kept hands it over (never marked read without being handed over)
  const Q2 = { app: "claude", id: "claude-save-receive-later" };
  const lq2 = await call("link_create", { primary: P, advisor: Q2, request: "Read me later." });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  const seq2 = state().saveSeq;
  await assert.rejects(call("receive", { side: "claude", endpoint: Q2 }), /nothing was done/);
  await recover();
  await until(() => state().saveSeq > seq2, 8000);
  assert.ok(!reqOf(lq2.id).readAt, "still unread once state.json is written");
  assert.ok((await call("receive", { side: "claude", endpoint: Q2 })).messages.some((x) => x.linkId === lq2.id && /Read me later\./.test(x.text)), "handed over now");
  await call("link_close", { linkId: lq2.id });

  // neither writable: the change an app asked for whose own save failed is
  // said may be lost; the next ones aren't taken on at all; the outbox waits
  // (501 files too: none applied twice); then each once
  const Z = { app: "claude", id: "claude-save-z" };
  const Y = { app: "claude", id: "claude-save-many" };
  const l = await call("link_create", { primary: P, advisor: Y, request: "Woken many times." });
  const m = reqOf(l.id);
  const revZ = (await call("status", { endpoint: Z })).autoRev;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  await assert.rejects(call("auto_set", { endpoint: Z, on: false }), /couldn't save it .* may be lost if the bridge stops/);
  await assert.rejects(call("auto_set", { endpoint: Z, on: false }), /nothing was done/);
  await assert.rejects(call("receive", { side: "claude", endpoint: Y }), /nothing was done/);
  assert.equal((await call("status", { endpoint: Z })).autoRev, revZ + 1, "the first applied once, the refused ones not at all");
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(dir, "outbox", `zz-${String(i).padStart(4, "0")}.json`), JSON.stringify({ op: "wake_ack", args: { ids: [m.id], at: Date.now() } }));
  await sleep(1000);
  assert.equal(outbox().length, 501, "none removed while nothing can be kept");
  await recover();
  assert.equal(state().messages.find((x) => x.id === m.id).wakes, 501, "each applied once");
  assert.equal(state().autoRev[`claude:${Z.id}`], revZ + 1, "kept once");
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_RETRY_MS;
  await call("link_close", { linkId: l.id });
  await call("auto_set", { endpoint: W, on: false });
  console.log("41 a state.json that can't be replaced: kept beside it (taken by a new owner, join codes and all; the later saveSeq wins; a losing process touches nothing), nothing sent and no hook acting on it until state.json is written; neither writable: nothing taken on (a receive undone), the outbox waits, then each once; a file that can't be read when an owner takes over is waited for (a newer version's, found then, not taken over), a damaged one moved aside");
}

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
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7482" };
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
fs.rmSync(work2, { recursive: true, force: true });

fs.rmSync(dir, { recursive: true, force: true });
console.log("\nfailure tests passed");
process.exit(0);
