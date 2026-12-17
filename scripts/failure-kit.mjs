// Shared by the test-failure*.mjs parts (one file was too long to run in
// step with the others): each part gets its own throwaway data dir and broker
// port block, ChatGPT faked through <data dir>/fake-codex.json, and the
// watch's timing scaled down (first checks after ~20 ms, deadline ~4 s).
//
// Call failureKit(import.meta.filename) before importing src/broker.mjs: it
// sets the environment the broker reads when it loads.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { ports, sleep, until as waitFor } from "./testkit.mjs";

export function failureKit(file) {
  const port = ports(file);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-failure-"));
  Object.assign(process.env, {
    AGENT_REVIEW_BRIDGE_DIR: dir,
    AGENT_REVIEW_BRIDGE_PORT: port(0),
    AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
    AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1",
    AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.0002",
    AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"),
    // ChatGPT Desktop counts as running unless a step says otherwise
    AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1",
  });
  const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
  // (loaded only when first called, after the environment above is set)
  const call = async (...a) => (await import("../src/broker.mjs")).call(...a);
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const fakeFile = path.join(dir, "fake-codex.json");
  const fake = (obj) => fs.writeFileSync(fakeFile, JSON.stringify(obj));
  const until = (fn, ms = 4000) => waitFor(fn, ms, "", 25);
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
  const reqOf = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request");
  const failedFor = (id) => state().messages.filter((m) => m.kind === "failed" && m.about === id);

  // 19-28: what Tolga's review of PR #25 asked for (every turn, mostly), and
  // the tests after them. Shared: a folder outside git, the reviews of one
  // reviewer, a chat's notes.
  const work2 = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-tolga-"));
  fs.writeFileSync(path.join(work2, "f.txt"), "x");
  const reviewsTo2 = (to) => state().messages.filter((m) => m.kind === "review-request" && m.toEndpoint.id === to.id);
  const notesFor2 = (who) => state().notes.filter((n) => n.to.id === who.id && !n.deliveredAt);
  const end2 = (who, last, extra = {}) => runHook(who.app, "stop", { session_id: who.id, cwd: work2, last_assistant_message: last, ...extra });
  const everyOn = (who, reviewer, extra = {}) => call("auto_set", { endpoint: who, on: true, everyTurn: true, reviewer, paths: [{ path: work2, fp: null, head: null }], ...extra });
  const delivered2 = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.op === "fake-codex-deliver");
  const readEvents = (d) => (fs.existsSync(path.join(d, "events.jsonl")) ? fs.readFileSync(path.join(d, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  // an owner of its own over a copy of a state file: what it does in its first moments
  async function ownerOver(stateObj, fakeObj, ms = 1500) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-owner-"));
    try {
      fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(stateObj));
      if (fakeObj) fs.writeFileSync(path.join(d, "fake-codex.json"), JSON.stringify(fakeObj));
      const script = `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); await new Promise((r) => setTimeout(r, ${ms})); process.exit(0);`;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(4) } });
      return { state: JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8")), events: readEvents(d) };
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
  // an owner of its own over a state file and outbox files (a takeover), with
  // the state written normally; `then` runs after ms
  async function ownerWith({ state: stateObj, pending, outbox = {}, prepare, env: extraEnv = {} }, ms, then = "") {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-takeover-"));
    try {
      if (stateObj) fs.writeFileSync(path.join(d, "state.json"), JSON.stringify(stateObj));
      if (pending) fs.writeFileSync(path.join(d, "state.json.pending"), JSON.stringify(pending));
      prepare?.(d);
      fs.mkdirSync(path.join(d, "outbox"));
      for (const [name, body] of Object.entries(outbox)) fs.writeFileSync(path.join(d, "outbox", name), body);
      // (no deadline within the time it runs: a review it sends isn't sent again)
      const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(6), AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "600000" };
      delete env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
      delete env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL;
      Object.assign(env, extraEnv);
      const script = `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("status"); await new Promise((r) => setTimeout(r, ${ms})); ${then} process.exit(0);`;
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
      const read = (f) => (fs.existsSync(path.join(d, f)) ? JSON.parse(fs.readFileSync(path.join(d, f), "utf8")) : null);
      const pendingNow = fs.existsSync(path.join(d, "state.json.pending")) && fs.statSync(path.join(d, "state.json.pending")).isFile() ? read("state.json.pending") : null;
      return { state: read("state.json"), pending: pendingNow, events: readEvents(d), outbox: fs.readdirSync(path.join(d, "outbox")), files: fs.readdirSync(d), out };
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
  // the end of a part: its folders gone, and the broker it owns with them
  function done(what) {
    fs.rmSync(work2, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\nfailure tests ${what} passed`);
    process.exit(0);
  }

  return {
    port, dir, brokerUrl, sleep, state, fakeFile, fake, until, hook, runHook, reqOf, failedFor,
    work2, reviewsTo2, notesFor2, end2, everyOn, delivered2, ownerOver, ownerWith, done,
    CLAUDE: { app: "claude", id: "claude-fail-1" },
    CLAUDE2: { app: "claude", id: "claude-fail-2" },
    GPT: { app: "openai", id: "gpt-fail-thread" },
    gptPrimary: { app: "openai", id: "gpt-asker" },
  };
}
