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
  AGENT_REVIEW_BRIDGE_PORT: "7461",
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
  CLAUDE_CONFIG_DIR: path.dirname(registry),
  CLAUDE_CODE_HOST_SESSION_ID: hostId,
});
const { activeTurn, beginProbe, probeHook, seedDirectory, withActivationLock, desktopChat, desktopProcess } = await import("../src/claude-desktop.mjs");
const { listenerFile, STATE_FILE } = await import("../src/broker.mjs");
const { makeNamed } = await import("../src/reviewers.mjs");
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
  if (process.platform === "darwin") {
    // Verify Swift bounded AX traversal refuses truncated trees on both limits.
    const selfTest = execFileSync("/usr/bin/swift", [path.resolve(import.meta.dirname, "../src/claude-wake.swift"), "--self-test"], { encoding: "utf8", timeout: 30_000 });
    assert.match(selfTest, /self-test ok/);
    let running = 0;
    await Promise.all([1, 2, 3].map(() => withActivationLock(async () => {
      assert.equal(++running, 1);
      await sleep(50);
      running--;
    })));
  }
  for (const thread_id of ["../bad", "", hostId]) assert.ok((await makeNamed([{ reviewer: "claude", thread_id }])).refused);
  assert.ok((await makeNamed([{ reviewer: "claude", thread_id: id, effort: "low" }])).refused);
  const register = (spare) => fs.writeFileSync(path.join(registry, process.pid + ".json"), JSON.stringify({ pid: process.pid, entrypoint: "claude-desktop", sessionId: id, hostSessionId: hostId, spare }));
  register(true);
  assert.equal(desktopProcess(id, hostId).spare, true);
  assert.equal(desktopProcess(id, "local_other"), null);
  assert.equal((await listen("SessionStart"))[0], 0);
  assert.ok(!fs.existsSync(file), "a spare cannot consume a delivery");
  register(false);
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
    assert.match((await tool("bridge_review", review)).content[0].text, /Nothing was sent/);
    assert.ok(!fs.existsSync(path.join(dir, "fake-opened.log")));
    const a = await tool("bridge_auto", { on: true, ...named, open: true, every_turn: true });
    assert.deepEqual(a.structuredContent.reviewer, endpoint);
    assert.equal(a.structuredContent.joinCode, undefined);
    assert.equal(fs.readFileSync(path.join(dir, "fake-opened.log"), "utf8").trim(), "claude://code/continue?session=" + hostId);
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
  if (process.platform === "darwin") await testCreation();
  console.log("Claude Desktop: record matching, spare, idle listener, scoped delivery passed");
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    child.kill();
    await once(child, "close");
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

async function testCreation() {
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_PORT: "7462", AGENT_REVIEW_BRIDGE_CLAUDE_BIN: "fixture-claude",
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
    await runBroker(7463, `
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
      await runBroker(7464, `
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
        await runBroker(7465, `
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
        fs.rmSync(tdir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(rdir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(wdir, { recursive: true, force: true });
  }
}
