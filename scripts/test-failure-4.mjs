// When the other side can't answer, continued from test-failure-3.mjs.
// Tests 34 to 40; shared set-up and helpers in failure-kit.mjs.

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
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(5), AGENT_REVIEW_BRIDGE_TEST_PROTOCOL: "20" }, encoding: "utf8" });
    assert.match(out, /state was last written by a newer version of agent-review-bridge \(protocol 22\) than this app runs \(20\), so nothing was done\. Quit the app fully and open it again/);
    assert.equal(fs.readFileSync(path.join(d, "state.json"), "utf8"), before, "the state untouched");
    assert.ok(fs.existsSync(path.join(d, "outbox", "1-1-aaaaaa.json")), "its outbox untouched");
    assert.ok(!fs.existsSync(path.join(d, "events.jsonl")) || !fs.readFileSync(path.join(d, "events.jsonl"), "utf8").includes("broker-start"), "it never owned it");
    // the same version takes it over as before
    const same = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(5) }, encoding: "utf8" });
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

done("34-40");
