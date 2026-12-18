// Shared by the smoke*.mjs parts (one file was too long to run in step with
// the others): end to end over MCP, two real server processes (Claude side
// with a session id in its env, ChatGPT side identified by _meta.threadId per
// call), the hooks as subprocesses, a throwaway git repo for diffs, a
// throwaway broker. Codex delivery is faked (AGENT_REVIEW_BRIDGE_FAKE_CODEX).
// Each part has its own data dir, repo and ports.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { connectServer, reply } from "./mcp-kit.mjs";
import { bridgeEnv, eventsOf, gitFor, ports, sleep, spawnHook, stateOf } from "./testkit.mjs";

export async function smokeKit(file) {
  const port = ports(file);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-smoke-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-repo-"));
  // nothing is really opened, unless a step says otherwise
  const env = { ...process.env, ...bridgeEnv(dir, port(0)), AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1" };
  delete env.CLAUDE_CODE_HOST_SESSION_ID; // a server run from inside Claude Desktop would inherit its own
  env.CLAUDE_CONFIG_DIR = path.join(dir, "claude"); // throwaway Claude sessions, never the real ones
  env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR = path.join(dir, "desktop-sessions"); // Claude Desktop's records of its sessions, made up here
  // A session of Claude Desktop's Code tab: Desktop's own record of it, and the
  // environment its server gets
  function desktopSession(id, hostId) {
    const org = path.join(env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR, "account", "org");
    fs.mkdirSync(org, { recursive: true });
    fs.writeFileSync(path.join(org, `${hostId}.json`), JSON.stringify({ sessionId: hostId, cliSessionId: id }));
    return { CLAUDE_CODE_SESSION_ID: id, CLAUDE_CODE_HOST_SESSION_ID: hostId };
  }
  fs.mkdirSync(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR);
  fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md"), "Never commit without asking me.\n");
  const SESSION = "claude-session-smoke";

  const git = gitFor(repo);
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "parser.js"), "export const parse = (s) => s.split(',');\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  const connect = (side, extraEnv = {}) => connectServer(`smoke-${side}`, side, { ...env, ...extraEnv });
  const call = async (c, name, args = {}, meta) => {
    const r = await c.callTool({ name, arguments: args, ...(meta && { _meta: meta }) });
    assert.ok(!r.isError, `${name} failed: ${r.content?.[0]?.text}`);
    return r;
  };
  const textOf = (r) => reply(r).text;
  const runHook = (app, event, input, extraEnv = {}) => spawnHook(app, event, { hook_event_name: event, cwd: repo, ...input }, { env: { ...env, ...extraEnv } });
  const state = () => stateOf(dir);
  const events = () => eventsOf(dir);
  // the ChatGPT chats the bridge made (faked), in order; throws when it made none yet
  const made = () => JSON.parse(fs.readFileSync(path.join(dir, "fake-threads.json"), "utf8"));
  // a Claude chat listening, as its hook's own file says, until unlisten
  const listenerFile = (id) => path.join(dir, "listeners", `claude-${id}.json`);
  const listen = (id) => fs.writeFileSync(listenerFile(id), JSON.stringify({ pid: process.pid, startedAt: Date.now(), beat: Date.now() }));
  const unlisten = (id) => fs.rmSync(listenerFile(id), { force: true });
  // what a ChatGPT chat's call carries: which chat it is, and (asGptIn) its turn's folder
  const asGpt = (threadId) => ({ threadId, sessionId: threadId });
  const asGptIn = (threadId, cwd) => ({ ...asGpt(threadId), "x-codex-turn-metadata": { cwd } });
  // what a ChatGPT thread was handed (the whole message, faked delivery)
  async function deliveredTo(threadId, re, tries = 40) {
    for (let i = 0; i < tries; i++) {
      const hit = events().find((e) => e.op === "fake-codex-deliver" && e.threadId === threadId && re.test(e.text));
      if (hit) return hit.text;
      await sleep(100);
    }
    throw new Error(`nothing matching ${re} delivered to ${threadId}`);
  }
  async function receiveUntil(c, meta, re) {
    for (let i = 0; i < 40; i++) {
      const t = textOf(await call(c, "bridge_receive", {}, meta));
      if (re.test(t)) return t;
      await sleep(100);
    }
    throw new Error(`no message matching ${re}`);
  }
  // a Claude chat's turn end (its Stop hook's turn_ok), once the bridge took it in
  async function turnEnded(sessionId) {
    for (let i = 0; i < 40; i++) {
      if (state().endpoints?.[`claude:${sessionId}`]?.lastOkAt) return;
      await sleep(100);
    }
    throw new Error(`${sessionId}'s turn end wasn't taken in`);
  }

  const claude = await connect("claude", { CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PROJECT_DIR: repo });
  const openai = await connect("openai");
  // the end of a part: both servers closed, and the broker with them
  async function done() {
    await claude.close();
    await openai.close();
    console.log(`smoke ok (${dir})`);
    process.exit(0);
  }

  return {
    dir, repo, env, desktopSession, git, connect, call, textOf, sleep, runHook, state, events, made, listen, unlisten, deliveredTo, receiveUntil, turnEnded, claude, openai, done,
    asGpt, asGptIn,
    SESSION,
    THREAD: "gpt-thread-smoke",
    REVIEWER: "gpt-thread-reviewer",
  };
}
