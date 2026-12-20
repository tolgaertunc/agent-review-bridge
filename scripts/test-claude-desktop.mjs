// Local Desktop records and a real hook. Never open an app or call a model.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { ports } from "./testkit.mjs";

const port = ports(import.meta.filename);
const rm = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-desktop-"));
const org = path.join(dir, "desktop", "account", "org");
const registry = path.join(dir, "claude", "sessions");
const id = "192bc2a8-0045-4045-900f-4cdf44987407";
const hostId = "local_" + id;
const endpoint = { app: "claude", id };
Object.assign(process.env, {
  AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR: path.join(dir, "desktop"),
  AGENT_REVIEW_BRIDGE_DIR: dir,
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: dir,
  AGENT_REVIEW_BRIDGE_PORT: port(0),
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
  CLAUDE_CONFIG_DIR: path.dirname(registry),
  CLAUDE_CODE_HOST_SESSION_ID: hostId,
});
const { activeTurn, beginProbe, canCreateClaude, hasMacOs15Lockf, hasSwift, probeHook, safeExecutable, seedDirectory, wakeBinary, withActivationLock, desktopChat, desktopProcess } = await import("../src/claude-desktop.mjs");
const { bridgePrompt, listenerFile, STATE_FILE } = await import("../src/broker.mjs");
const { claudeCreationRefusal, makeNamed } = await import("../src/reviewers.mjs");
const file = listenerFile(endpoint);
let child;
function listen(event) {
  child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../src/hook.mjs"), "--app", "claude", "--event", "listen"], { timeout: 8000 });
  child.stdin.end(JSON.stringify({ session_id: id, hook_event_name: event }));
  return once(child, "close");
}
try {
  fs.mkdirSync(org, { recursive: true });
  fs.mkdirSync(registry, { recursive: true });
  const record = (extra = {}) => fs.writeFileSync(path.join(org, hostId + ".json"), JSON.stringify({ sessionId: hostId, cliSessionId: id, ...extra }));
  record({ isArchived: true });
  assert.equal(desktopChat(id), null);
  record({ enteredWorktree: { cliSessionId: "other" } });
  assert.equal(desktopChat(id), null);
  record();
  assert.equal(desktopChat(id), hostId);
  const duplicate = "local_" + crypto.randomUUID();
  const other = path.join(org, duplicate + ".json");
  fs.writeFileSync(other, JSON.stringify({ sessionId: duplicate, cliSessionId: id }));
  assert.equal(desktopChat(id), null);
  assert.equal(seedDirectory(null, other), org);
  fs.unlinkSync(other);
  assert.equal(activeTurn({ status: "busy", spare: true }), false);
  assert.equal(activeTurn({ status: "busy", spare: false }), true);
  const { lastPrompt, stampPrompt } = await import("../src/made.mjs");
  stampPrompt(endpoint, "previous");
  const previous = lastPrompt(endpoint);
  const prompt = beginProbe(id);
  for (const event of ["prompt", "stop"]) {
    const input = JSON.stringify({ session_id: id, turn_id: "check", prompt: "<system-reminder>Desktop</system-reminder>\n\n" + prompt });
    assert.equal(execFileSync(process.execPath, ["src/hook.mjs", "--app", "claude", "--event", event], { input }).length, 0);
  }
  assert.deepEqual(lastPrompt(endpoint), previous);
  assert.deepEqual(fs.readdirSync(path.join(dir, "outbox")), []);
  assert.equal(probeHook(id, "prompt", prompt, "replay"), false);
  assert.equal(probeHook(id, "prompt", beginProbe(id), "test"), true);
  assert.equal(probeHook(id, "stop", null, "other"), false);
  assert.equal(probeHook(id, "stopfail", null, "test"), true);
  beginProbe(id);
  assert.equal(probeHook(id, "prompt", "real user"), false);
  assert.equal(probeHook(id, "stop"), false);
  if (process.platform === "darwin" && hasSwift()) {
    // Verify Swift bounded AX traversal refuses truncated and unreadable trees.
    const selfTest = execFileSync("/usr/bin/swift", ["-module-cache-path", path.join(dir, "swift-modcache"), path.resolve(import.meta.dirname, "../src/claude-wake.swift"), "--self-test"], { encoding: "utf8", timeout: 30_000 });
    assert.match(selfTest, /self-test ok/);
    if (hasMacOs15Lockf()) {
      let running = 0;
      await Promise.all([1, 2, 3].map(() => withActivationLock(async () => {
        assert.equal(++running, 1);
        await sleep(50);
        running--;
      })));
    }
    // Read-only wakeBinary({ compile: false }) must not create bin/ on disk,
    // and safeExecutable rejects writable files/dirs and symlinks.
    const helperPath = path.resolve(import.meta.dirname, "../src/claude-wake.swift");
    assert.equal(await wakeBinary(helperPath, { compile: false }), null);
    assert.ok(!fs.existsSync(path.join(dir, "bin")), "read-only wakeBinary does not create bin dir");
    const safeDir = path.join(dir, "safe-bin");
    fs.mkdirSync(safeDir, { mode: 0o700 });
    const safeFile = path.join(safeDir, "helper");
    fs.writeFileSync(safeFile, "#!/bin/sh\n", { mode: 0o700 });
    assert.equal(safeExecutable(safeDir, safeFile), true);
    fs.chmodSync(safeFile, 0o777);
    assert.equal(safeExecutable(safeDir, safeFile), false);
    fs.chmodSync(safeFile, 0o700);
    const linkFile = path.join(safeDir, "helper-link");
    fs.symlinkSync(safeFile, linkFile);
    assert.equal(safeExecutable(safeDir, linkFile), false);
    fs.chmodSync(safeDir, 0o777);
    assert.equal(safeExecutable(safeDir, safeFile), false);
    rm(safeDir);
    // macOS < 15 (Darwin < 24) gate refuses creation and non-deferred lockf.
    process.env.AGENT_REVIEW_BRIDGE_TEST_DARWIN_MAJOR = "23";
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "on" }));
    try {
      assert.equal(hasMacOs15Lockf(), false);
      assert.equal(canCreateClaude(), false);
      assert.match(claudeCreationRefusal(), /macOS 15/);
      await assert.rejects(withActivationLock(async () => {}), (e) => !e.deferred && /macOS 15/.test(e.message));
    } finally {
      delete process.env.AGENT_REVIEW_BRIDGE_TEST_DARWIN_MAJOR;
      fs.rmSync(path.join(dir, "config.json"), { force: true });
    }
  }
  // bridgePrompt recognizes both prefixed and pre-upgrade unprefixed waiting notices.
  {
    const { inlineText } = await import("../src/review-messages.mjs");
    const wNotice = { id: "m99", from: "bridge", toEndpoint: { app: "openai", id: "req" }, kind: "waiting", linkId: "L9", about: "m98", text: "Waiting for permission", ts: Date.now(), dispatch: { state: "sent" } };
    const prefixedPrompt = inlineText(wNotice);
    const preUpgradePrompt = prefixedPrompt.replace(/^❗❗❗ /, "");
    assert.notEqual(preUpgradePrompt, prefixedPrompt);
    assert.equal(bridgePrompt({ messages: [wNotice] }, { app: "openai", id: "req" }, prefixedPrompt), true, "prefixed waiting prompt recognized");
    assert.equal(bridgePrompt({ messages: [wNotice] }, { app: "openai", id: "req" }, preUpgradePrompt), true, "pre-upgrade unprefixed waiting prompt recognized");
  }
  for (const thread_id of ["../bad", "", hostId]) assert.ok((await makeNamed([{ reviewer: "claude", thread_id }])).refused);
  assert.ok((await makeNamed([{ reviewer: "claude", thread_id: id, effort: "low" }])).refused);
  const register = (spare) => fs.writeFileSync(path.join(registry, process.pid + ".json"), JSON.stringify({ pid: process.pid, entrypoint: "claude-desktop", sessionId: id, hostSessionId: hostId, spare }));
  register(true);
  assert.equal(desktopProcess(id, hostId).spare, true);
  assert.equal(desktopProcess(id, null).spare, true);
  assert.equal(desktopProcess(id, "local_other"), null);
  // Seed a live pending delivery so the spare guard (not the unlinked exit) is
  // what blocks SessionStart from arming or waking.
  fs.writeFileSync(STATE_FILE, JSON.stringify({ links: { L0: { active: true, advisor: endpoint } }, messages: [{ id: "m0", kind: "message", text: "spare-check", from: "openai", toEndpoint: endpoint }] }));
  assert.equal((await listen("SessionStart"))[0], 0);
  assert.ok(!fs.existsSync(file), "a spare cannot consume a delivery");
  // Even when Desktop's session JSON is missing or half-written (unreadable),
  // SessionStart must still guard against warming a spare process.
  const desktopRecordPath = path.join(org, hostId + ".json");
  fs.rmSync(desktopRecordPath, { force: true });
  assert.equal((await listen("SessionStart"))[0], 0);
  assert.ok(!fs.existsSync(file), "spare blocked when Desktop record is missing");
  fs.writeFileSync(desktopRecordPath, "{ \"sessionId\":");
  assert.equal((await listen("SessionStart"))[0], 0);
  assert.ok(!fs.existsSync(file), "spare blocked when Desktop record is half-written");
  record();
  // Control: a non-spare SessionStart DOES wake and deliver the pending message.
  register(false);
  {
    const ctrl = listen("SessionStart");
    let ctrlErr = "";
    child.stderr.on("data", (chunk) => { ctrlErr += chunk; });
    assert.equal((await ctrl)[0], 2, "non-spare SessionStart wakes for pending delivery");
    assert.match(ctrlErr, /spare-check/);
    assert.ok(!fs.existsSync(file));
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify({ messages: [] }));
  assert.equal((await listen("Stop"))[0], 0, "unpaired Desktop chats do not keep a listener");
  fs.writeFileSync(STATE_FILE, JSON.stringify({ messages: [], hosts: { [id]: hostId } }));
  assert.equal((await listen("Stop"))[0], 0, "plain hosts entry without armed listener does not keep a listener alive");
  fs.writeFileSync(STATE_FILE, JSON.stringify({ messages: [], hosts: { [id]: hostId }, desktopListeners: { [id]: hostId }, links: process.platform === "darwin" ? {} : { L1: { active: true, advisor: endpoint } } }));
  const closed = listen("Stop");
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  for (let i = 0; i < 50 && !fs.existsSync(file); i++) await sleep(60);
  assert.equal(JSON.parse(fs.readFileSync(file)).hostId, hostId);
  await sleep(1200);
  assert.ok(fs.existsSync(file), "stays armed between turns");
  const message = { id: "m1", kind: "message", text: "only here", from: "openai", toEndpoint: endpoint };
  fs.writeFileSync(STATE_FILE, JSON.stringify({ messages: [message, { ...message, id: "m2", text: "not here", toEndpoint: { ...endpoint, id: "other" } }] }));
  assert.equal((await closed)[0], 2);
  assert.match(output, /only here/);
  assert.doesNotMatch(output, /not here/);
  assert.ok(!fs.existsSync(file));
  // A detached hook must retire even if its launcher never closes it.
  fs.writeFileSync(STATE_FILE, JSON.stringify({ links: { L1: { active: true, advisor: endpoint } }, messages: [] }));
  const launcher = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawn } from "node:child_process";
    const hook = spawn(process.execPath, ["src/hook.mjs", "--app", "claude", "--event", "listen"],
      { stdio: ["pipe", "ignore", "ignore"], detached: true });
    hook.stdin.end(JSON.stringify({ session_id: "${id}", hook_event_name: "Stop" }));
    hook.unref();
    setTimeout(() => process.exit(0), 5000);
  `], { env: { ...process.env, CLAUDE_CODE_HOST_SESSION_ID: "", AGENT_REVIEW_BRIDGE_LISTEN_MAX_S: "8" } });
  try {
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await sleep(60);
    assert.equal(JSON.parse(fs.readFileSync(file)).parent, launcher.pid);
  } finally {
    launcher.kill();
  }
  for (let i = 0; i < 50 && fs.existsSync(file); i++) await sleep(60);
  assert.ok(!fs.existsSync(file), "orphan listener retired");
  fs.rmSync(STATE_FILE);
  fs.rmSync(path.join(dir, "outbox"), { recursive: true });
  const client = new Client({ name: "desktop-test", version: "1" });
  const tool = async (name, args) => {
    const r = await client.callTool({ name, arguments: args, _meta: { threadId: "requester" } });
    assert.ok(!r.isError, r.content[0].text);
    return r;
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/server.mjs", "--side", "openai"], env: process.env, stderr: "ignore" }));
    const named = { reviewer: "claude", thread_id: id };
    const review = { ...named, request: "Check this plan.", kind: "plan" };
    // Rejected multi-reviewer, duplicate-UUID, or reach-refused calls must NOT
    // arm desktopListeners or open/probe any chat.
    const unarmedId = "992bc2a8-0045-4045-900f-4cdf44987415";
    const unarmedHost = "local_" + unarmedId;
    fs.writeFileSync(path.join(org, unarmedHost + ".json"), JSON.stringify({ sessionId: unarmedHost, cliSessionId: unarmedId }));
    const badReview = await tool("bridge_review", { request: "Plan", kind: "plan", reviewer: "claude", thread_id: unarmedId, also: [{ reviewer: "claude", thread_id: "not-a-uuid" }] });
    assert.match(badReview.content[0].text, /Nothing was sent/);
    const dupReview = await tool("bridge_review", { request: "Plan", kind: "plan", reviewer: "claude", thread_id: unarmedId, open: true, also: [{ reviewer: "claude", thread_id: unarmedId }] });
    assert.match(dupReview.content[0].text, /Nothing was sent: the same chat is named for two reviewers/);
    const badAuto = await tool("bridge_auto", { on: true, reviewer: "claude", thread_id: unarmedId, also: [{ reviewer: "claude", thread_id: "not-a-uuid" }] });
    assert.match(badAuto.content[0].text, /Nothing changed/);
    assert.ok(!fs.existsSync(path.join(dir, "fake-opened.log")), "duplicate review did not open or probe");
    assert.equal((fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {}).desktopListeners?.[unarmedId], undefined, "rejected call did not arm desktopListeners");
    // While the Desktop chat is already open without a listener and automation is off,
    // reach refuses and recommends reviewer='join' without calling openUrl or arming.
    assert.match((await tool("bridge_review", review)).content[0].text, /reviewer='join'/);
    assert.match((await tool("bridge_auto", { on: true, ...named, open: true })).content[0].text, /reviewer='join'/);
    assert.ok(!fs.existsSync(path.join(dir, "fake-opened.log")));
    assert.equal((fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {}).desktopListeners?.[id], undefined, "reach-refused idle chat was not armed");
    // Once the chat is genuinely closed (no live process record), open: true opens claude://code/continue.
    fs.rmSync(path.join(registry, process.pid + ".json"), { force: true });
    assert.match((await tool("bridge_review", review)).content[0].text, /Nothing was sent/);
    assert.ok(!fs.existsSync(path.join(dir, "fake-opened.log")));
    // Multi-target refusal after target 1 opens rolls back target 1's new arm
    // while preserving any chat that was already armed prior to the call.
    const rollbackId = "a92bc2a8-0045-4045-900f-4cdf44987416";
    const rollbackHost = "local_" + rollbackId;
    fs.writeFileSync(path.join(org, rollbackHost + ".json"), JSON.stringify({ sessionId: rollbackHost, cliSessionId: rollbackId }));
    // unarmedId is idle without listener, so target 2 fails reach after target 1 arms.
    fs.writeFileSync(path.join(registry, process.pid + ".json"), JSON.stringify({ pid: process.pid, entrypoint: "claude-desktop", sessionId: unarmedId, hostSessionId: unarmedHost, status: "idle" }));
    const partialFail = await tool("bridge_review", { request: "Partial", kind: "plan", open: true, reviewer: "claude", thread_id: rollbackId, also: [{ reviewer: "claude", thread_id: unarmedId }] });
    assert.match(partialFail.content[0].text, /reviewer='join'/);
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).desktopListeners?.[rollbackId], undefined, "newly armed target 1 rolled back on target 2 refusal");
    fs.rmSync(path.join(dir, "fake-opened.log"), { force: true });
    const a = await tool("bridge_auto", { on: true, ...named, open: true, every_turn: true });
    assert.deepEqual(a.structuredContent.reviewer, endpoint);
    assert.equal(a.structuredContent.joinCode, undefined);
    assert.equal(fs.readFileSync(path.join(dir, "fake-opened.log"), "utf8").trim(), "claude://code/continue?session=" + hostId);
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).desktopListeners?.[id], hostId, "committed auto call armed target");
    // Replacing a named Claude reviewer with new_reviewer=true when automation is
    // off must use a join slot (never silently create a ChatGPT thread), in both
    // every-turn and key-moment modes.
    const fakeThreadsFile = path.join(dir, "fake-threads.json");
    assert.ok(!fs.existsSync(fakeThreadsFile), "no ChatGPT threads yet");
    const replacedEt = await tool("bridge_auto", { on: true, new_reviewer: true, every_turn: true });
    assert.equal(replacedEt.structuredContent.reviewer, null, "every-turn new_reviewer cleared reviewer");
    assert.ok(replacedEt.structuredContent.joinCode, "every-turn new_reviewer produced a join code");
    assert.ok(!fs.existsSync(fakeThreadsFile), "every-turn new_reviewer did not create a ChatGPT thread");
    // Key-moment mode: re-select Claude UUID, verify a rejected multi-target
    // review preserves its prior arm, verify bridge_auto with reviewer='openai'
    // or reviewer='join' without new_reviewer catches implicit main/extra
    // duplicates before reaching or opening, then replace with new_reviewer=true.
    fs.writeFileSync(file, JSON.stringify({ beat: Date.now(), hostId, pid: process.pid }));
    await tool("bridge_auto", { on: true, ...named, every_turn: false });
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(dir, "fake-opened.log"), { force: true });
    for (const provider of ["openai", "join"]) {
      const dupAuto = await tool("bridge_auto", { on: true, reviewer: provider, open: true, also: [{ reviewer: "claude", thread_id: id }] });
      assert.match(dupAuto.content[0].text, /Nothing changed: the same chat is named for two of auto mode's reviewer places/);
      assert.ok(!fs.existsSync(path.join(dir, "fake-opened.log")), `implicit duplicate with reviewer='${provider}' did not open or probe`);
    }
    fs.writeFileSync(file, JSON.stringify({ beat: Date.now(), hostId, pid: process.pid }));
    const preserveFail = await tool("bridge_review", { request: "Preserve", kind: "plan", open: true, reviewer: "claude", thread_id: id, also: [{ reviewer: "claude", thread_id: unarmedId }] });
    assert.match(preserveFail.content[0].text, /reviewer='join'/);
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).desktopListeners?.[id], hostId, "prior arm preserved on failed multi-target review");
    fs.rmSync(path.join(registry, process.pid + ".json"), { force: true });
    const replacedKm = await tool("bridge_auto", { on: true, new_reviewer: true, every_turn: false });
    assert.equal(replacedKm.structuredContent.reviewer, null, "key-moment new_reviewer cleared reviewer");
    assert.equal(replacedKm.structuredContent.joinReviewer, true, "key-moment new_reviewer switched to join slot");
    const nextKmRev = await tool("bridge_review", { request: "After replace", kind: "plan" });
    assert.ok(nextKmRev.structuredContent?.joinCode, "next key-moment review gave join code instead of ChatGPT thread");
    assert.ok(!fs.existsSync(fakeThreadsFile), "key-moment new_reviewer did not create a ChatGPT thread");
    await tool("bridge_unlink", {});
    await tool("bridge_auto", { on: true, ...named, every_turn: true });
    fs.writeFileSync(file, JSON.stringify({ beat: Date.now(), hostId, pid: process.pid }));
    const msg = await tool("bridge_send", { text: "Follow-up" });
    assert.deepEqual(msg.structuredContent.to, endpoint);
    await tool("bridge_auto", { on: false });
    const one = await tool("bridge_review", review);
    assert.deepEqual(one.structuredContent.reviewer, endpoint);
    assert.match(one.content[0].text, /End this turn now/);
    const mixed = await tool("bridge_review", { reviewer: "join", request: "Plan", kind: "plan", also: [named] });
    assert.deepEqual(mixed.structuredContent.group[1].advisor, endpoint);
    // Retiring stale approval notices on answer, close, and failure.
    const { call } = await import("../src/broker.mjs");
    const primaryEp = { app: "openai", id: "requester" };
    const mkWaiting = async (reqSuffix) => {
      const created = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Check " + reqSuffix, plan: true });
      const st0 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      const req = st0.messages.find((m) => m.linkId === created.id && m.kind === "review-request");
      await call("wake_ack", { ids: [req.id], at: Date.now() - 10_000 });
      await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
      const st1 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      const wait = st1.messages.find((m) => m.kind === "waiting" && m.about === req.id);
      assert.ok(wait, "waiting notice created");
      return { linkId: created.id, reqId: req.id, waitId: wait.id };
    };
    const wClose = await mkWaiting("close");
    await call("link_close", { linkId: wClose.linkId });
    let stAfter = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    let wMsg = stAfter.messages.find((m) => m.id === wClose.waitId);
    assert.equal(wMsg.obsolete, true, "closing a review marks waiting notice obsolete");
    assert.ok(wMsg.dispatch?.state === "sent" || wMsg.dropped, "waiting notice either already sent (obsolete for queue removal) or dropped on close");
    const wFail = await mkWaiting("fail");
    await call("turn_failed", { endpoint, at: Date.now() + 1000, error: "rate_limit" });
    stAfter = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    wMsg = stAfter.messages.find((m) => m.id === wFail.waitId);
    assert.equal(wMsg.obsolete, true, "failing a review marks waiting notice obsolete");
    assert.ok(wMsg.dispatch?.state === "sent" || wMsg.dropped, "waiting notice either already sent (obsolete for queue removal) or dropped on fail");
    // Undelivered waiting notice (to a Claude requester) is dropped on close and fail.
    const claudePrimary = { app: "claude", id: "392bc2a8-0045-4045-900f-4cdf44987409" };
    const createdClaude = await call("link_create", { primary: claudePrimary, advisor: endpoint, request: "Check undelivered", plan: true });
    const reqClaude = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === createdClaude.id && m.kind === "review-request");
    await call("wake_ack", { ids: [reqClaude.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const waitClaude = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === reqClaude.id);
    assert.ok(waitClaude && !waitClaude.readAt);
    await call("link_close", { linkId: createdClaude.id });
    const afterClaude = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === waitClaude.id);
    assert.equal(afterClaude.dropped, "the review was closed");
    // Unlinking an every-turn reviewer must retire L...:waiting notes before the next prompt,
    // and closing a link or turning auto off must retire plain-message waiting notices too.
    await call("auto_set", { endpoint: primaryEp, on: true, everyTurn: true, reviewer: endpoint });
    const etLink = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Turn review", everyTurn: true });
    const etReq = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === etLink.id && m.kind === "review-request");
    await call("wake_ack", { ids: [etReq.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    assert.ok(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes.some((n) => !n.deliveredAt && n.key === `${etLink.id}:waiting`), "every-turn waiting note created");
    // A plain message reply on the same link retires only its own message-keyed
    // waiting note, never the still-waiting review's L...:waiting reminder.
    const etMsg = await call("send", { endpoint: primaryEp, linkId: etLink.id, text: "Side question" });
    await call("wake_ack", { ids: [etMsg.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now() + 10, what: "Read" });
    assert.ok(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes.some((n) => !n.deliveredAt && n.key === `${etMsg.id}:waiting`), "plain message waiting note created");
    await call("send", { endpoint, linkId: etLink.id, replyTo: etMsg.id, text: "Side answer" });
    const notesAfterReply = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes;
    assert.ok(!notesAfterReply.some((n) => !n.deliveredAt && n.key === `${etMsg.id}:waiting`), "plain reply retired its own waiting note");
    assert.ok(notesAfterReply.some((n) => !n.deliveredAt && n.key === `${etLink.id}:waiting`), "plain reply preserved the review's L...:waiting note");
    await call("link_close", { endpoint });
    assert.ok(!JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes.some((n) => !n.deliveredAt && n.key === `${etLink.id}:waiting`), "every-turn waiting note retired on unlink");
    // Auto-off retires every-turn waiting notes too.
    await call("auto_set", { endpoint: primaryEp, on: true, everyTurn: true, reviewer: endpoint });
    const etLink2 = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Turn review 2", everyTurn: true });
    const etReq2 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === etLink2.id && m.kind === "review-request");
    await call("wake_ack", { ids: [etReq2.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    assert.ok(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes.some((n) => !n.deliveredAt && n.key === `${etLink2.id}:waiting`));
    await call("auto_set", { endpoint: primaryEp, on: false });
    assert.ok(!JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).notes.some((n) => !n.deliveredAt && n.key === `${etLink2.id}:waiting`), "every-turn waiting note retired on auto off");
    // Plain message waiting notice on an open link is retired when the link closes.
    const msgLink = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Msg link", plan: true });
    const sentPlain = await call("send", { endpoint: primaryEp, linkId: msgLink.id, text: "Question" });
    await call("wake_ack", { ids: [sentPlain.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const plainWait = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === sentPlain.id);
    assert.ok(plainWait, "plain message waiting notice created");
    await call("link_close", { linkId: msgLink.id });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === plainWait.id).obsolete, true, "plain message waiting notice retired on link close");
    // Answering a one-off review (op_advise) closes the link and retires waiting
    // notices for plain messages on that link (no pairing remains).
    const advLink = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Adv link", plan: true });
    const advReq = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === advLink.id && m.kind === "review-request");
    const advPlain = await call("send", { endpoint: primaryEp, linkId: advLink.id, text: "Side question before advise" });
    await call("wake_ack", { ids: [advReq.id, advPlain.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const advPlainWait = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === advPlain.id);
    assert.ok(advPlainWait, "plain message waiting notice created before advise");
    await call("advise", { endpoint, requestId: advReq.id, decision: "approved", note: "Approved" });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === advPlainWait.id).obsolete, true, "op_advise retired plain message waiting notice on closed one-off link");
    // Failing a one-off review (fail via turn_failed) also retires side plain-message
    // waiting notices on that closed link.
    const failSideLink = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Fail side link", plan: true });
    const failSideReq = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === failSideLink.id && m.kind === "review-request");
    const failSidePlain = await call("send", { endpoint: primaryEp, linkId: failSideLink.id, text: "Side question before fail" });
    await call("wake_ack", { ids: [failSideReq.id, failSidePlain.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const failSidePlainWait = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === failSidePlain.id);
    assert.ok(failSidePlainWait, "plain message waiting notice created before fail");
    await call("turn_failed", { endpoint, at: Date.now() + 1000, error: "rate_limit" });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === failSidePlainWait.id).obsolete, true, "fail retired plain message waiting notice on closed one-off link");
    // When auto pairing remains open, op_advise preserves the side plain-message
    // waiting notice (replies are still possible via pairing), and replacing the
    // reviewer while auto stays on retires it once replies are no longer possible.
    await call("auto_set", { endpoint: primaryEp, on: true, everyTurn: false, reviewer: endpoint });
    const pairedLink = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Paired link", plan: true });
    const pairedReq = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === pairedLink.id && m.kind === "review-request");
    const pairedPlain = await call("send", { endpoint: primaryEp, linkId: pairedLink.id, text: "Side question while paired" });
    await call("wake_ack", { ids: [pairedReq.id, pairedPlain.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const pairedPlainWait = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === pairedPlain.id);
    assert.ok(pairedPlainWait, "plain message waiting notice created while paired");
    await call("advise", { endpoint, requestId: pairedReq.id, decision: "approved", note: "Approved" });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === pairedPlainWait.id).obsolete, undefined, "op_advise kept plain message waiting notice while auto pairing allows replies");
    await call("auto_set", { endpoint: primaryEp, on: true, everyTurn: false, reviewer: null });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === pairedPlainWait.id).obsolete, true, "replacing reviewer while auto stays on retired plain message waiting notice");
    await call("auto_set", { endpoint: primaryEp, on: false });
    // Superseded group closes and retires its waiting notices.
    const autoGrp = await call("auto_set", { endpoint: primaryEp, on: true, reviewer: endpoint, extra: [{ endpoint: null, joinReviewer: true }] });
    const extraSlot = autoGrp.extra[0].slot;
    const grp1 = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Group 1", plan: true, also: [{ advisor: null, autoExtra: extraSlot }] });
    const grpReq1 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.linkId === grp1.id && m.kind === "review-request");
    await call("wake_ack", { ids: [grpReq1.id], at: Date.now() - 10_000 });
    await call("permission_wait", { endpoint, at: Date.now(), what: "Bash" });
    const grpWait1 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.kind === "waiting" && m.about === grpReq1.id);
    assert.ok(grpWait1);
    const grp2 = await call("link_create", { primary: primaryEp, advisor: endpoint, request: "Group 2", plan: true, also: [{ advisor: null, autoExtra: extraSlot }] });
    await call("link_join", { endpoint: { app: "claude", id: "492bc2a8-0045-4045-900f-4cdf44987410" }, code: grp2.group[1].joinCode });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).messages.find((m) => m.id === grpWait1.id).obsolete, true, "superseded group waiting notice retired");
    await call("auto_set", { endpoint: primaryEp, on: false });
    // Transient op_host refusal must not disarm an armed desktopListener.
    const transientEp = { app: "claude", id: "792bc2a8-0045-4045-900f-4cdf44987413" };
    await call("reviewer_chat", { endpoint: transientEp });
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).desktopListeners[transientEp.id], true);
    const badHost = await call("host", { endpoint: transientEp, hostId: "local_unverified" });
    assert.equal(badHost.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")).desktopListeners[transientEp.id], true, "transient refusal keeps armed reviewer listener");
  } finally {
    await client.close();
  }
  await testNoticeWithdrawals();
  if (process.platform === "darwin" && hasMacOs15Lockf()) await testCreation();
  console.log("Claude Desktop: record matching, spare, idle listener, scoped delivery passed");
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    child.kill();
    await once(child, "close");
  }
  rm(dir);
}

async function testCreation() {
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_PORT: port(1), AGENT_REVIEW_BRIDGE_CLAUDE_BIN: "fixture-claude",
    CLAUDE_CODE_MESSAGING_TOKEN: "test", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_PROJECT_DIR: dir };
  delete env.AGENT_REVIEW_BRIDGE_FAKE_OPEN;
  delete env.CLAUDE_CODE_HOST_SESSION_ID;
  delete env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
  fs.mkdirSync(path.join(dir, "usr/bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "usr/bin/swift"), "");
  const events = () => fs.readFileSync(path.join(dir, "events"), "utf8").trim().split("\n");
  const connect = async (session) => {
    const c = new Client({ name: "desktop-fixture", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "./scripts/fake-claude-desktop.mjs", "src/server.mjs", "--side", session ? "claude" : "openai"],
      env: session ? { ...env, CLAUDE_CODE_SESSION_ID: session } : env, stderr: "inherit" }));
    return c;
  };
  const primary = await connect();
  const tool = async (name, args) => {
    const r = await primary.callTool({ name, arguments: args, _meta: { threadId: "desktop-primary" } });
    assert.ok(!r.isError, r.content[0].text);
    return r;
  };
  const auto = async (args) => {
    const r = await tool("bridge_auto", { on: true, paths: [dir], ...args });
    assert.ok(r.structuredContent, r.content[0].text);
    return r.structuredContent;
  };
  try {
    // Automation is opt-in ("off" by default in config.json).
    const offRefused = await tool("bridge_auto", { on: true, reviewer: "claude", paths: [dir] });
    assert.match(offRefused.content[0].text, /claudeDesktopAutomation/);
    const offAuto = await auto({ every_turn: true });
    assert.ok(offAuto.joinCode, "without claudeDesktopAutomation='on', auto mode defaults to manual join code");
    await tool("bridge_auto", { on: false });
    // Turning it on in config.json takes effect without restarting the server.
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "on" }));
    fs.writeFileSync(path.join(dir, "pending-claude-corrupt"), "{ bad json");
    fs.writeFileSync(path.join(dir, "closed"), "");
    assert.match((await tool("bridge_auto", { on: true })).content[0].text, /absolute project path/);
    assert.match((await tool("bridge_auto", { on: true, paths: [dir] })).content[0].text, /open=true/);
    assert.match((await tool("bridge_review", { request: "Plan", kind: "plan", paths: [dir] })).content[0].text, /open=true/);
    assert.ok(!fs.existsSync(path.join(dir, "events")));
    const timeout = path.join(dir, "timeout");
    fs.writeFileSync(timeout, "");
    const interrupted = await tool("bridge_auto", { on: true, paths: [dir], open: true, model: "haiku" });
    assert.match(interrupted.content[0].text, /seed interrupted/);
    fs.unlinkSync(timeout);
    const reject = path.join(dir, "reject-draft");
    fs.writeFileSync(reject, "");
    const refused = await tool("bridge_auto", { on: true, paths: [dir], open: true, model: "haiku" });
    assert.match(refused.content[0].text, /reserved for a retry/);
    fs.unlinkSync(reject);
    const first = (await auto({ open: true, model: "haiku" })).reviewer;
    assert.ok(refused.content[0].text.includes(first.id));
    assert.ok(interrupted.content[0].text.includes(first.id));
    assert.equal(first.app, "claude");
    assert.ok(!fs.existsSync(path.join(dir, "pending-claude-corrupt")), "corrupt reservation pruned");
    assert.equal((await auto({ model: "Haiku" })).reviewer.id, first.id);
    assert.deepEqual(events(), ["seed", "draft-foreground", "foreground"]);
    // Turning claudeDesktopAutomation off while a desktopCreated chat is standing
    // still lets bridge_auto and bridge_review reuse that standing chat, while
    // refusing creation of a different/new Claude chat.
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "off" }));
    assert.equal((await auto({ reviewer: "claude", model: "haiku" })).reviewer.id, first.id, "bridge_auto reuses standing Claude chat with automation off");
    const reusedReview = await tool("bridge_review", { request: "Reuse standing", kind: "plan", paths: [dir], reviewer: "claude", model: "haiku" });
    assert.deepEqual(reusedReview.structuredContent?.reviewer, first, "bridge_review reuses standing Claude chat with automation off");
    await tool("bridge_unlink", {});
    const blockedNew = await tool("bridge_auto", { on: true, paths: [dir], reviewer: "claude", model: "sonnet" });
    assert.match(blockedNew.content[0].text, /claudeDesktopAutomation/, "new Claude chat refused when automation off");
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "on" }));
    // Turning claudeDesktopAutomation off while waiting on the creation lock
    // aborts before seeding or probing.
    const seedsBeforeLockToggle = events().filter((s) => s === "seed").length;
    let releaseLock;
    let lockHeld;
    const heldReady = new Promise((r) => { lockHeld = r; });
    const lockTask = withActivationLock(async () => {
      lockHeld();
      await new Promise((r) => { releaseLock = r; });
    }, "claude-creation.lock");
    await heldReady;
    const toggleReq = tool("bridge_auto", { on: true, paths: [dir], reviewer: "claude", model: "opus", effort: "high" });
    await sleep(150);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "off" }));
    releaseLock();
    await lockTask;
    const toggleRes = await toggleReq;
    assert.match(toggleRes.content[0].text, /claudeDesktopAutomation/, "disabling automation mid-lock aborts creation");
    assert.equal(events().filter((s) => s === "seed").length, seedsBeforeLockToggle, "no seed ran after automation turned off during lock");
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ claudeDesktopAutomation: "on" }));
    const next = (await auto({ model: "sonnet" })).reviewer;
    assert.notEqual(next.id, first.id);
    assert.equal(next.model, "sonnet");
    await tool("bridge_send", { text: "Test recovery" });
    const typing = path.join(dir, "typing");
    fs.writeFileSync(typing, "");
    fs.unlinkSync(listenerFile(next));
    const waitFor = async (event) => {
      for (let i = 0; i < 180 && !events().includes(event); i++) await sleep(100);
      assert.ok(events().includes(event), events().join(","));
    };
    await waitFor("deferred");
    fs.unlinkSync(typing);
    await waitFor("background");
    // A created Claude extra reviewer that unlinks must fall back to a join
    // code (never silently recreate a new Desktop chat).
    const withCreatedExtra = await auto({ also: [{ reviewer: "claude", model: "opus" }] });
    const extraCreated = withCreatedExtra.extra[0].endpoint;
    assert.equal(extraCreated.app, "claude");
    const seedsBeforeUnlink = events().filter((s) => s === "seed").length;
    assert.equal(seedsBeforeUnlink, 3);
    for (const session of [extraCreated.id, next.id]) {
      const reviewer = await connect(session);
      try {
        const r = await reviewer.callTool({ name: "bridge_unlink", arguments: {} });
        assert.ok(!r.isError, r.content[0].text);
      } finally {
        await reviewer.close();
      }
    }
    const review = await tool("bridge_review", { kind: "plan", request: "Check" });
    assert.ok(review.structuredContent?.group?.[0].joinCode, review.content[0].text);
    assert.ok(review.structuredContent.group[1].joinCode, "released created Claude extra requires join code");
    assert.ok((await auto({ every_turn: true, new_reviewer: true, also: [] })).joinCode);
    assert.equal(events().filter((s) => s === "seed").length, seedsBeforeUnlink, "no extra seed created after unlink");
    // Manually-joined (non-created) Claude Desktop chat with live process and
    // dead listener must queue bridge_send to wait instead of refusing.
    const manualId = "292bc2a8-0045-4045-900f-4cdf44987408";
    const manualHost = "local_" + manualId;
    fs.writeFileSync(path.join(org, manualHost + ".json"), JSON.stringify({ sessionId: manualHost, cliSessionId: manualId }));
    fs.writeFileSync(path.join(registry, process.pid + ".json"), JSON.stringify({ pid: process.pid, entrypoint: "claude-desktop", sessionId: manualId, hostSessionId: manualHost, status: "idle" }));
    fs.writeFileSync(listenerFile({ app: "claude", id: manualId }), JSON.stringify({ beat: Date.now(), hostId: manualHost, pid: process.pid }));
    await auto({ reviewer: "claude", thread_id: manualId, every_turn: false });
    fs.unlinkSync(listenerFile({ app: "claude", id: manualId }));
    const queued = await tool("bridge_send", { text: "Queued for manual chat" });
    assert.deepEqual(queued.structuredContent?.to, { app: "claude", id: manualId }, queued.content[0].text);
    assert.match(queued.content[0].text, /isn't listening right now/);
    // Manual Claude chat with an active review link and dead listener must also
    // queue bridge_send on that checked link ID rather than refusing.
    fs.writeFileSync(listenerFile({ app: "claude", id: manualId }), JSON.stringify({ beat: Date.now(), hostId: manualHost, pid: process.pid }));
    const openManualReview = await tool("bridge_review", { request: "Active manual review", kind: "plan" });
    const openManualLinkId = openManualReview.structuredContent?.id;
    assert.ok(openManualLinkId, openManualReview.content[0].text);
    fs.unlinkSync(listenerFile({ app: "claude", id: manualId }));
    const queuedOnLink = await tool("bridge_send", { text: "Follow-up on active link" });
    assert.equal(queuedOnLink.structuredContent?.linkId, openManualLinkId, queuedOnLink.content[0].text);
    assert.match(queuedOnLink.content[0].text, /isn't listening right now/);
    // Mixed bridge_auto with an existing Claude chat and a new Claude reviewer
    // with an invalid path must fail before reaching or probing the existing chat.
    const eventsBeforeBadPath = events().length;
    const badMixed = await tool("bridge_auto", { on: true, reviewer: "claude", thread_id: manualId, paths: [path.join(dir, "does-not-exist")], also: [{ reviewer: "claude", model: "haiku" }] });
    assert.match(badMixed.content[0].text, /Project path not found/);
    assert.equal(events().length, eventsBeforeBadPath, "no activation ran for existing chat when new reviewer path was invalid");
    // A synchronous openUrl failure after an interrupted seed with no transcript
    // must clear the reservation instead of stranding the slot for 30 minutes.
    await tool("bridge_auto", { on: false });
    fs.writeFileSync(timeout, "");
    const interrupted2 = await tool("bridge_auto", { on: true, paths: [dir], open: true, model: "opus", effort: "low" });
    assert.match(interrupted2.content[0].text, /seed interrupted/);
    fs.unlinkSync(timeout);
    const failOpen = path.join(dir, "fail-open");
    fs.writeFileSync(failOpen, "");
    const cleared = await tool("bridge_auto", { on: true, paths: [dir], open: true, model: "opus", effort: "low" });
    assert.match(cleared.content[0].text, /reservation was cleared/);
    fs.unlinkSync(failOpen);
    const recovered = (await auto({ open: true, model: "opus", effort: "low" })).reviewer;
    assert.equal(recovered.app, "claude");
    assert.ok(!interrupted2.content[0].text.includes(recovered.id), "fresh session created after cleared interrupted reservation");
    // Multi-chat creation: when chat 2 fails, chat 1's pending reservation stays
    // on disk so retrying reuses chat 1 instead of seeding a duplicate.
    const pendingFiles = () => fs.readdirSync(dir).filter((n) => n.startsWith("pending-claude-"));
    assert.deepEqual(pendingFiles(), []);
    const seedsBeforeMulti = events().filter((s) => s === "seed").length;
    fs.writeFileSync(path.join(dir, "fail-seed-match"), "sonnet");
    const multiFail = await tool("bridge_auto", { on: true, paths: [dir], open: true, reviewer: "claude", model: "haiku", effort: "medium", new_reviewer: true, also: [{ reviewer: "claude", model: "sonnet", effort: "low" }] });
    assert.match(multiFail.content[0].text, /Nothing changed/);
    assert.equal(pendingFiles().length, 1, "chat 1 reservation kept on disk when chat 2 failed");
    fs.rmSync(path.join(dir, "fail-seed-match"), { force: true });
    const seedsAfterMultiFail = events().filter((s) => s === "seed").length;
    const multiOk = await auto({ open: true, reviewer: "claude", model: "haiku", effort: "medium", new_reviewer: true, also: [{ reviewer: "claude", model: "sonnet", effort: "low" }] });
    assert.equal(multiOk.reviewer.app, "claude");
    assert.equal(multiOk.extra[0].endpoint.app, "claude");
    assert.equal(events().filter((s) => s === "seed").length, seedsAfterMultiFail + 1, "retry reused chat 1 reservation and seeded only chat 2");
    assert.ok(events().filter((s) => s === "seed").length >= seedsBeforeMulti + 2);
    assert.deepEqual(pendingFiles(), [], "all pending reservations committed after multi-chat auto_set");
  } finally {
    await primary.close();
  }
}

// Exercise real broker withdrawal paths (timeout, reconcile close during lookup,
// transient first-removal failure + retry, and broker takeover).
async function testNoticeWithdrawals() {
  const wdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-withdraw-"));
  const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
  const runBroker = (port, script, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          AGENT_REVIEW_BRIDGE_DIR: wdir,
          AGENT_REVIEW_BRIDGE_CONFIG_DIR: wdir,
          AGENT_REVIEW_BRIDGE_PORT: String(port),
          AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
          AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1",
          AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => { out += d; });
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err || out}`))));
    });
  try {
    // 1. Timeout during deliverOnce + transient first removal failure -> retried & withdrawn.
    fs.writeFileSync(path.join(wdir, "fake-codex.json"), JSON.stringify({ withdraw: true, withdrawFailFirst: 1, deliverRejectAfter: 250 }));
    await runBroker(port(2), `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      const { call, DATA_DIR, STATE_FILE } = await import(${JSON.stringify(brokerUrl)});
      const p = { app: "openai", id: "req-timeout" };
      const r = { app: "claude", id: "592bc2a8-0045-4045-900f-4cdf44987411" };
      const link = await call("link_create", { primary: p, advisor: r, request: "Check", plan: true });
      const st0 = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      const req = st0.messages.find((m) => m.linkId === link.id && m.kind === "review-request");
      await call("wake_ack", { ids: [req.id], at: Date.now() - 10_000 });
      await call("permission_wait", { endpoint: r, at: Date.now(), what: "Bash" });
      await new Promise((res) => setTimeout(res, 80));
      // Close while waiting notice's deliverOnce is still in flight (past queueing).
      await call("link_close", { linkId: link.id });
      const logFile = path.join(DATA_DIR, "fake-withdraw.jsonl");
      const deadline = Date.now() + 5000;
      let entries = [];
      while (Date.now() < deadline) {
        if (fs.existsSync(logFile)) {
          entries = fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
          if (entries.some((e) => e.ok)) break;
        }
        await new Promise((res) => setTimeout(res, 50));
      }
      assert.ok(entries.some((e) => e.ok === false && e.try === 1), "first withdrawal failed transiently");
      assert.ok(entries.some((e) => e.ok === true), "retry after timeout + failed removal succeeded");
      const stEnd = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      const waitMsg = stEnd.messages.find((m) => m.kind === "waiting" && m.about === req.id);
      assert.ok(waitMsg.withdrawnAt, "withdrawnAt persisted");
      process.exit(0);
    `);

    // 2. Close during reconcile lookup — even after bridge_receive sets readAt
    // on the in-flight notice — drops & withdraws it and unblocks the next
    // delivery to the same managed ChatGPT thread.
    const rdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-withdraw-rec-"));
    try {
      const old = Date.now() - 60_000;
      const cid = "cid-reconcile-wait";
      const managedThread = { app: "openai", id: "req-rec" };
      const reviewerEp = { app: "claude", id: "692bc2a8-0045-4045-900f-4cdf44987412" };
      fs.writeFileSync(path.join(rdir, "fake-codex.json"), JSON.stringify({ withdraw: true, turns: { [cid]: { state: "unknown" } } }));
      fs.writeFileSync(
        path.join(rdir, "state.json"),
        JSON.stringify({
          protocol: 40,
          saveSeq: 1,
          seq: 5,
          linkSeq: 1,
          notes: [],
          reviewerChats: { "openai:req-rec": old },
          links: {
            L1: { id: "L1", mode: "review", active: true, createdAt: old, primary: managedThread, advisor: reviewerEp, advisories: [], round: 1, plan: true },
            L2: { id: "L2", mode: "review", active: true, createdAt: old, primary: managedThread, advisor: reviewerEp, advisories: [], round: 1, plan: true },
          },
          messages: [
            { id: "m1", from: "openai", to: "claude", toEndpoint: reviewerEp, kind: "review-request", linkId: "L1", text: "Check", ts: old, readAt: old, wokenAt: old },
            { id: "m2", from: "bridge", to: "openai", toEndpoint: managedThread, kind: "waiting", linkId: "L1", about: "m1", text: "Waiting", ts: old, readAt: null, dispatch: { state: "sending", at: old, attempt: 1, clientId: cid, queueing: old, wake: true } },
            { id: "m3", from: "openai", to: "claude", toEndpoint: reviewerEp, kind: "review-request", linkId: "L2", text: "Check 2", ts: old, readAt: old, wokenAt: old },
          ],
        }),
      );
      await runBroker(port(3), `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import path from "node:path";
        const { call, DATA_DIR, STATE_FILE } = await import(${JSON.stringify(brokerUrl)});
        const managedThread = { app: "openai", id: "req-rec" };
        const reviewerEp = { app: "claude", id: "692bc2a8-0045-4045-900f-4cdf44987412" };
        // Trigger dispatch -> reconcile starts lookup (unknown triggers WATCH.recheck pause).
        await call("status");
        // Reading the in-flight notice via bridge_receive sets readAt while dispatch is checking.
        const rec = await call("receive", { side: "openai", endpoint: managedThread });
        assert.ok(rec.messages.some((m) => m.id === "m2"), "receive read in-flight notice");
        // Retiring the review must still drop m2 out of OPEN_SEND so the next delivery to
        // the same managed thread is not blocked forever.
        await call("link_close", { linkId: "L1" });
        await call("advise", { endpoint: reviewerEp, requestId: "m3", decision: "approved", note: "Looks good" });
        const logFile = path.join(DATA_DIR, "fake-withdraw.jsonl");
        const deadline = Date.now() + 5000;
        let entries = [];
        let stEnd;
        while (Date.now() < deadline) {
          if (fs.existsSync(logFile)) {
            entries = fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
          }
          stEnd = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
          const nextRes = stEnd.messages.find((m) => m.linkId === "L2" && m.kind === "review-result");
          if (entries.some((e) => e.ok && e.clientId === ${JSON.stringify(cid)}) && nextRes?.dispatch?.state === "sent") break;
          await new Promise((res) => setTimeout(res, 50));
        }
        assert.ok(entries.some((e) => e.ok && e.clientId === ${JSON.stringify(cid)}), "withdrawal ran after reconcile settled");
        const m2 = stEnd.messages.find((m) => m.id === "m2");
        assert.equal(m2.dispatch.state, "dropped", "in-flight notice dropped despite readAt");
        assert.ok(m2.withdrawnAt);
        const nextRes = stEnd.messages.find((m) => m.linkId === "L2" && m.kind === "review-result");
        assert.equal(nextRes?.dispatch?.state, "sent", "next delivery to managed thread was not blocked");
        process.exit(0);
      `, { AGENT_REVIEW_BRIDGE_DIR: rdir, AGENT_REVIEW_BRIDGE_CONFIG_DIR: rdir });

      // 3. Broker takeover drops a pre-upgrade obsolete waiting notice stuck in OPEN_SEND,
      // withdraws it, unblocks the managed thread, and migrates pre-upgrade claude reviewerChats
      // into desktopListeners.
      const tdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-withdraw-takeover-"));
      try {
        const cid2 = "cid-takeover-wait";
        const preUpgradeClaude = "892bc2a8-0045-4045-900f-4cdf44987414";
        fs.writeFileSync(path.join(tdir, "fake-codex.json"), JSON.stringify({ withdraw: true }));
        fs.writeFileSync(
          path.join(tdir, "state.json"),
          JSON.stringify({
            protocol: 39,
            saveSeq: 1,
            seq: 3,
            linkSeq: 1,
            notes: [],
            reviewerChats: { "openai:req-to": old, ["claude:" + preUpgradeClaude]: old },
            links: {},
            messages: [
              { id: "m2", from: "bridge", to: "openai", toEndpoint: { app: "openai", id: "req-to" }, kind: "waiting", linkId: "L1", about: "m1", text: "Waiting", ts: old, readAt: old, obsolete: true, dispatch: { state: "sending", at: old, attempt: 1, clientId: cid2, queueing: old, wake: true } },
              { id: "m3", from: "claude", to: "openai", toEndpoint: { app: "openai", id: "req-to" }, kind: "review-result", linkId: "L1", text: "Result", ts: old, readAt: null },
            ],
          }),
        );
        await runBroker(port(4), `
          import assert from "node:assert/strict";
          import fs from "node:fs";
          import path from "node:path";
          const { call, DATA_DIR, STATE_FILE } = await import(${JSON.stringify(brokerUrl)});
          await call("status");
          const logFile = path.join(DATA_DIR, "fake-withdraw.jsonl");
          const deadline = Date.now() + 5000;
          let entries = [];
          let stEnd;
          while (Date.now() < deadline) {
            if (fs.existsSync(logFile)) {
              entries = fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
            }
            stEnd = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
            if (entries.some((e) => e.ok && e.clientId === ${JSON.stringify(cid2)}) && stEnd.messages.find((m) => m.id === "m3")?.dispatch?.state === "sent") break;
            await new Promise((res) => setTimeout(res, 50));
          }
          assert.ok(entries.some((e) => e.ok && e.clientId === ${JSON.stringify(cid2)}), "takeover broker withdrew obsolete OPEN_SEND notice");
          const m2 = stEnd.messages.find((m) => m.id === "m2");
          assert.equal(m2.dispatch.state, "dropped", "pre-upgrade obsolete OPEN_SEND notice dropped");
          assert.ok(m2.withdrawnAt);
          assert.equal(stEnd.messages.find((m) => m.id === "m3")?.dispatch?.state, "sent", "managed thread unblocked after pre-upgrade obsolete notice dropped");
          assert.equal(stEnd.desktopListeners?.[${JSON.stringify(preUpgradeClaude)}], true, "pre-upgrade claude reviewerChat migrated to desktopListeners");
          process.exit(0);
        `, { AGENT_REVIEW_BRIDGE_DIR: tdir, AGENT_REVIEW_BRIDGE_CONFIG_DIR: tdir });
      } finally {
        rm(tdir);
      }
      // 4. Distinct withdrawal statuses: "not_found" retries once for non-sent
      // dropped notice and persists withdrawStatus; "edited" stops immediately.
      const sdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-withdraw-status-"));
      try {
        const cidNf = "cid-status-nf";
        const cidEd = "cid-status-ed";
        fs.writeFileSync(path.join(sdir, "fake-codex.json"), JSON.stringify({ withdraw: true, withdrawStatus: "not_found" }));
        fs.writeFileSync(
          path.join(sdir, "state.json"),
          JSON.stringify({
            protocol: 41,
            saveSeq: 1,
            seq: 3,
            linkSeq: 1,
            notes: [],
            links: {},
            messages: [
              { id: "m2", from: "bridge", to: "openai", toEndpoint: { app: "openai", id: "req-nf" }, kind: "waiting", linkId: "L1", about: "m1", text: "Waiting NF", ts: old, readAt: null, obsolete: true, dropped: "answered", dispatch: { state: "dropped", at: old, attempt: 1, clientId: cidNf, queueing: old, wake: true } },
            ],
          }),
        );
        await runBroker(port(5), `
          import assert from "node:assert/strict";
          import fs from "node:fs";
          import path from "node:path";
          const { call, DATA_DIR, STATE_FILE } = await import(${JSON.stringify(brokerUrl)});
          await call("status");
          const logFile = path.join(DATA_DIR, "fake-withdraw.jsonl");
          const deadline = Date.now() + 5000;
          let stEnd;
          while (Date.now() < deadline) {
            stEnd = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
            if (stEnd.messages.find((m) => m.id === "m2")?.withdrawnAt) break;
            await new Promise((res) => setTimeout(res, 50));
          }
          const entries = fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
          assert.equal(entries.filter((e) => e.clientId === ${JSON.stringify(cidNf)}).length, 2, "not_found on non-sent notice retried once");
          const m2 = stEnd.messages.find((m) => m.id === "m2");
          assert.equal(m2.withdrawStatus, "not_found");
          process.exit(0);
        `, { AGENT_REVIEW_BRIDGE_DIR: sdir, AGENT_REVIEW_BRIDGE_CONFIG_DIR: sdir });

        const edir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-withdraw-edited-"));
        try {
          fs.writeFileSync(path.join(edir, "fake-codex.json"), JSON.stringify({ withdraw: true, withdrawStatus: "edited" }));
          fs.writeFileSync(
            path.join(edir, "state.json"),
            JSON.stringify({
              protocol: 41,
              saveSeq: 1,
              seq: 3,
              linkSeq: 1,
              notes: [],
              links: {},
              messages: [
                { id: "m2", from: "bridge", to: "openai", toEndpoint: { app: "openai", id: "req-ed" }, kind: "waiting", linkId: "L1", about: "m1", text: "Waiting ED", ts: old, readAt: null, obsolete: true, dropped: "answered", dispatch: { state: "dropped", at: old, attempt: 1, clientId: cidEd, queueing: old, wake: true } },
              ],
            }),
          );
          await runBroker(port(6), `
            import assert from "node:assert/strict";
            import fs from "node:fs";
            import path from "node:path";
            const { call, DATA_DIR, STATE_FILE } = await import(${JSON.stringify(brokerUrl)});
            await call("status");
            const logFile = path.join(DATA_DIR, "fake-withdraw.jsonl");
            const deadline = Date.now() + 5000;
            let stEnd;
            while (Date.now() < deadline) {
              stEnd = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
              if (stEnd.messages.find((m) => m.id === "m2")?.withdrawnAt) break;
              await new Promise((res) => setTimeout(res, 50));
            }
            const entries = fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
            assert.equal(entries.filter((e) => e.clientId === ${JSON.stringify(cidEd)}).length, 1, "edited stopped on first try");
            const m2 = stEnd.messages.find((m) => m.id === "m2");
            assert.equal(m2.withdrawStatus, "edited");
            process.exit(0);
          `, { AGENT_REVIEW_BRIDGE_DIR: edir, AGENT_REVIEW_BRIDGE_CONFIG_DIR: edir });
        } finally {
          rm(edir);
        }
      } finally {
        rm(sdir);
      }
    } finally {
      rm(rdir);
    }
  } finally {
    rm(wdir);
  }
}
