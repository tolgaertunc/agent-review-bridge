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
  fs.writeFileSync(STATE_FILE, JSON.stringify({ messages: [], hosts: { [id]: hostId }, links: process.platform === "darwin" ? {} : { L1: { active: true, advisor: endpoint } } }));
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
  } finally {
    await client.close();
  }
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
    fs.writeFileSync(path.join(dir, "closed"), "");
    assert.match((await tool("bridge_auto", { on: true })).content[0].text, /open=true/);
    assert.match((await tool("bridge_review", { request: "Plan", kind: "plan" })).content[0].text, /open=true/);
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
    await auto({ also: [{ reviewer: "claude", thread_id: first.id }] });
    for (const session of [first.id, next.id]) {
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
    assert.ok(review.structuredContent.group[1].joinCode);
    assert.ok((await auto({ every_turn: true, new_reviewer: true, also: [] })).joinCode);
    assert.equal(events().filter((s) => s === "seed").length, 2);
  } finally {
    await primary.close();
  }
}
