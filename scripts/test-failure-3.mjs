// When the other side can't answer, continued from test-failure-2.mjs.
// Tests 19 to 33; shared set-up and helpers in failure-kit.mjs.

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
  const m = await until(() => reviewsTo2(G).find((x) => /turn big1/.test(x.text)), 120_000); // the full try reads 200 paths first (slow on a busy machine)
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

done("19-33");
