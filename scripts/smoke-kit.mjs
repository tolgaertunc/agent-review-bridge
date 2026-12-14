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
import { spawn, execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ports, sleep } from "./testkit.mjs";

export async function smokeKit(file) {
  const port = ports(file);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-smoke-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-repo-"));
  // ChatGPT counts as running and nothing is really opened, unless a step says otherwise
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: dir, AGENT_REVIEW_BRIDGE_PORT: port(0), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"), AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1", AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1" };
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
  const server = path.resolve(import.meta.dirname, "../src/server.mjs");
  const hook = path.resolve(import.meta.dirname, "../src/hook.mjs");
  const SESSION = "claude-session-smoke";

  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "parser.js"), "export const parse = (s) => s.split(',');\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  async function connect(side, extraEnv = {}) {
    const client = new Client({ name: `smoke-${side}`, version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, "--side", side], env: { ...env, ...extraEnv }, stderr: "ignore" }));
    return client;
  }
  const call = async (c, name, args = {}, meta) => {
    const r = await c.callTool({ name, arguments: args, ...(meta && { _meta: meta }) });
    assert.ok(!r.isError, `${name} failed: ${r.content?.[0]?.text}`);
    return r;
  };
  const textOf = (r) => r.content.map((c) => c.text).join("\n");
  function runHook(app, event, input, extraEnv = {}) {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [hook, "--app", app, "--event", event], { env: { ...env, ...extraEnv } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
      p.stdin.end(JSON.stringify({ hook_event_name: event, cwd: repo, ...input }));
    });
  }
  // what a ChatGPT thread was handed (the whole message, faked delivery)
  async function deliveredTo(threadId, re, tries = 40) {
    for (let i = 0; i < tries; i++) {
      const events = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const hit = events.find((e) => e.op === "fake-codex-deliver" && e.threadId === threadId && re.test(e.text));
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
      const s = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      if (s.endpoints?.[`claude:${sessionId}`]?.lastOkAt) return;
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
    port, dir, repo, env, desktopSession, server, hook, git, connect, call, textOf, sleep, runHook, deliveredTo, receiveUntil, turnEnded, claude, openai, done,
    SESSION,
    THREAD: "gpt-thread-smoke",
    REVIEWER: "gpt-thread-reviewer",
    asGpt: (threadId) => ({ threadId, sessionId: threadId }),
  };
}
