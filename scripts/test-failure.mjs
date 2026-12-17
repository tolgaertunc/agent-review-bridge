// When the other side can't answer: a ChatGPT turn that fails (a usage limit),
// a Claude turn ended by an API error (StopFailure), and the limits check.
// Tests 1 to 10; shared set-up and helpers in failure-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
import { failureKit } from "./failure-kit.mjs";

const { port, dir, brokerUrl, sleep, state, fake, until, runHook, reqOf, failedFor, work2, reviewsTo2, notesFor2, end2, everyOn, delivered2, ownerOver, ownerWith, done, CLAUDE, CLAUDE2, GPT, gptPrimary } = failureKit(import.meta.filename);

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
const first = spawn(
  process.execPath,
  ["--input-type=module", "-e", `const b=await import(${JSON.stringify(brokerUrl)});const r=await b.call("link_create",{primary:${JSON.stringify(CLAUDE)},advisor:${JSON.stringify(GPT)},request:"Review before takeover."});console.log(r.id);setInterval(()=>{},1000);`],
  { env: { ...process.env, AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "13" } },
);
const takeoverLink = (await new Promise((r) => first.stdout.once("data", r))).toString().trim();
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
// a send never takes it for left behind (see test-config-2, 8).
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
    const env10 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir10, AGENT_REVIEW_BRIDGE_PORT: port(1), AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.01" };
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
        const p = spawn(process.execPath, ["--input-type=module", "-e", `const b=await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)});await b.call("status");setInterval(()=>b.call("status").catch(()=>{}),300);${steps}setTimeout(()=>process.exit(0),${ms});`], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir11, AGENT_REVIEW_BRIDGE_PORT: port(1), ...env } });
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

done("1-10");
