// Shared by the test scripts: their broker ports, the environment of a broker
// under test, reading what it wrote, git in a throwaway repo, a broker or a
// hook in a process of its own, and waiting for something. Only node: modules
// are imported at the top, never src/: that reads the environment when it
// loads, and a script sets its own first.
//
// Ports: run-tests.mjs runs the scripts at the same time, so each one gets a
// block of its own (never the live bridge's 7457): ports(import.meta.filename)
// gives n => the n-th port of that script's block, as the string the
// AGENT_REVIEW_BRIDGE_PORT variable wants.

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

const FIRST = 7500;
const BLOCK = 20;
// order fixes each block: add a script at the end, never in between
const SCRIPTS = ["smoke", "test-link", "test-failure", "test-config", "test-headless", "test-antigravity", "test-doctor", "test-failure-2", "test-failure-3", "test-failure-4", "test-failure-5", "test-link-2", "test-link-3", "test-failure-6", "smoke-2", "smoke-3", "test-config-2"];

export function ports(file) {
  const name = path.basename(file, ".mjs");
  const at = SCRIPTS.indexOf(name);
  if (at < 0) throw new Error(`no port block for ${name}: add it to SCRIPTS in testkit.mjs`);
  return (n = 0) => {
    if (!(Number.isInteger(n) && n >= 0 && n < BLOCK)) throw new Error(`${name}: port ${n} is outside its block of ${BLOCK}`);
    return String(FIRST + at * BLOCK + n);
  };
}

// The environment of a broker with its data in dir: Codex and ChatGPT Desktop
// faked, the latter counted as running unless a step says otherwise. port is
// the port itself, as ports() gives it.
export const bridgeEnv = (dir, port) => ({
  AGENT_REVIEW_BRIDGE_DIR: dir,
  AGENT_REVIEW_BRIDGE_PORT: port,
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"),
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1",
  AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1",
});

// What the broker wrote, parsed. A missing, empty or broken file throws: a step
// that accepts one says so itself.
export const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
export const jsonLines = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
export const eventsOf = (dir) => jsonLines(path.join(dir, "events.jsonl"));

// git in dir, with an identity of its own so it can commit anywhere; pass
// { encoding: "utf8" } for what it prints
export const gitFor = (dir, options = { stdio: "ignore" }) => (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], options);

// node's arguments for a process that runs body with the broker module as b;
// how it's started, in which environment and how it ends is the caller's
const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
export const brokerScript = (body) => ["--input-type=module", "-e", `const b = await import(${JSON.stringify(brokerUrl)}); ${body}`];

// The broker module in this process, which owns the broker from here on, with a
// state.json written (as the tests before a file's part left one). Called once
// the script has set the environment: the module is loaded only now.
export async function ownBroker() {
  const broker = await import("../src/broker.mjs");
  await broker.call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" });
  await broker.call("link_close", { endpoint: { app: "claude", id: "probe" } });
  return broker;
}

// Runs src/hook.mjs as the apps do, with input on stdin exactly as given, and
// resolves once it has ended, however it did (killAfter: killed after that
// many ms).
export const hook = path.resolve(import.meta.dirname, "../src/hook.mjs");
export function spawnHook(app, event, input, { env = process.env, killAfter } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [hook, "--app", app, "--event", event], { env });
    let out = "";
    let err = "";
    const timer = killAfter && setTimeout(() => p.kill(), killAfter);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err, ms: Date.now() - t0 });
    });
    p.stdin.end(JSON.stringify(input));
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fn's first truthy value, looked for every `every` ms; past `ms`, an error
export async function until(fn, ms = 4000, what = "", every = 50) {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting${what ? ` ${what}` : ""}`);
  }
}

// what a broker under test does, looked for every 100 ms (the error says what)
export const waitFor = (fn, what, ms = 30_000) => until(fn, ms, `for ${what}`, 100);

// watches the event loop until the function it returns is called, which gives
// the longest it was held, in ms
export function watchLoop() {
  let worst = 0;
  let last = Date.now();
  const beat = setInterval(() => {
    worst = Math.max(worst, Date.now() - last);
    last = Date.now();
  }, 5);
  return () => {
    clearInterval(beat);
    return worst;
  };
}
