// Shared by the test-link*.mjs parts (one file was too long to run in step
// with the others): end-to-end tests of links and hooks against a throwaway
// data dir. The broker runs in the part's own process, src/hook.mjs runs as a
// real subprocess with hook JSON on stdin, Codex delivery is faked
// (AGENT_REVIEW_BRIDGE_FAKE_CODEX). Each part has its own data dir and ports.
//
// Call linkKit(import.meta.filename) before importing src/broker.mjs: it sets
// the environment the broker reads when it loads.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ports, sleep, until as waitFor } from "./testkit.mjs";

export function linkKit(file) {
  const port = ports(file);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-link-"));
  Object.assign(process.env, { AGENT_REVIEW_BRIDGE_DIR: dir, AGENT_REVIEW_BRIDGE_PORT: port(0), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"), AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1", AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR: path.join(dir, "desktop-sessions") });
  const hook = path.resolve(import.meta.dirname, "../src/hook.mjs");
  function runHook(app, event, input, { killAfter } = {}) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const p = spawn(process.execPath, [hook, "--app", app, "--event", event], { env: process.env });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      if (killAfter) setTimeout(() => p.kill(), killAfter);
      p.on("close", (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
      p.stdin.end(JSON.stringify({ hook_event_name: event, cwd: ".", ...input }));
    });
  }
  // the end of a part: what its hooks logged, and the broker it owns stopped
  function done() {
    const log = path.join(dir, "hooks.jsonl");
    console.log("\nhooks log:\n" + (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "(none)"));
    process.exit(0);
  }
  return {
    port,
    dir,
    sleep,
    sameTo: (a, b) => !!a && a.app === b.app && a.id === b.id,
    brokerUrl: new URL("../src/broker.mjs", import.meta.url).href,
    hook,
    events: () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    state: () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")),
    until: (fn, ms = 4000) => waitFor(fn, ms),
    runHook,
    done,
    CLAUDE: { app: "claude", id: "claude-session-1" },
    GPT: { app: "openai", id: "gpt-thread-1" },
    CLAUDE2: { app: "claude", id: "claude-session-2" },
  };
}
