// Shared by the test scripts: their broker ports, and waiting for something.
//
// Ports: run-tests.mjs runs the scripts at the same time, so each one gets a
// block of its own (never the live bridge's 7457): ports(import.meta.filename)
// gives n => the n-th port of that script's block, as the string the
// AGENT_REVIEW_BRIDGE_PORT variable wants.

import path from "node:path";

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
