// Runs the test scripts at the same time, a few at once, and reports each one
// as it ends (its output whole, never interleaved with another's). Every
// script keeps its own throwaway data dir and its own broker ports (see
// testkit.mjs), so they don't share anything.
//
//   node scripts/run-tests.mjs [suite or script...] [--jobs N] [--shard I/N] [--list]
//
// suite: core, integration or chats (default: core and integration); script:
// a script's name without .mjs, which runs its parts too (smoke runs smoke.mjs,
// smoke-2.mjs and smoke-3.mjs). --jobs:
// how many at once (default: the machine's parallelism). --shard I/N: the
// I-th of N even shares of the scripts, for CI runners that split the work.
// --list: the scripts that would run, in order, without running them.

import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// Each script with its weight: seconds alone on a Windows desktop. The
// heaviest start first, so they don't end up last; shards are balanced by it.
const SUITES = {
  core: [
    ["test-git.mjs", 49],
    ["test-chat-graph.mjs", 20],
    ["test-chats.mjs", 15],
    ["test-reviewers.mjs", 4],
    ["test-platform.mjs", 1],
    ["test-codex.mjs", 1],
    ["test-review-policy.mjs", 1],
  ],
  integration: [
    ["smoke-3.mjs", 91],
    ["test-antigravity.mjs", 86],
    ["smoke.mjs", 81],
    ["test-failure-5.mjs", 65],
    ["test-config-2.mjs", 45],
    ["test-link-3.mjs", 62],
    ["test-failure-2.mjs", 60],
    ["test-link-2.mjs", 59],
    ["test-failure-3.mjs", 58],
    ["test-headless.mjs", 57],
    ["test-link.mjs", 50],
    ["test-failure.mjs", 41],
    ["smoke-2.mjs", 40],
    ["test-doctor.mjs", 29],
    ["test-failure-6.mjs", 28],
    ["test-failure-4.mjs", 27],
    ["test-config.mjs", 22],
    ["test-claude-desktop.mjs", 20],
    ["test-install.mjs", 18],
  ],
};
SUITES.chats = SUITES.core.filter(([s]) => /^test-chat/.test(s));

function parse(argv) {
  const opts = { scripts: [], jobs: os.availableParallelism(), shard: null, list: false };
  const all = Object.values(SUITES).flat();
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split("=");
    const value = () => inline ?? argv[++i];
    if (flag === "--list") opts.list = true;
    else if (flag === "--jobs") opts.jobs = Math.max(1, Number(value()) || 1);
    else if (flag === "--shard") {
      const [n, of] = value().split("/").map(Number);
      if (!(n >= 1 && n <= of)) throw new Error(`--shard wants I/N with 1 <= I <= N, not ${argv[i]}`);
      opts.shard = { n, of };
    } else if (SUITES[flag]) opts.scripts.push(...SUITES[flag]);
    else {
      const parts = all.filter(([s]) => s === `${flag}.mjs` || (s.startsWith(`${flag}-`) && /^-\d+\.mjs$/.test(s.slice(flag.length))));
      if (!parts.length) throw new Error(`unknown suite, script or option: ${argv[i]} (suites: ${Object.keys(SUITES).join(", ")})`);
      opts.scripts.push(...parts);
    }
  }
  if (!opts.scripts.length) opts.scripts = [...SUITES.core, ...SUITES.integration];
  return opts;
}

// heaviest first; with shards, each script goes to the lightest shard so far
function plan({ scripts, shard }) {
  const all = [...new Map(scripts).entries()].sort((a, b) => b[1] - a[1]);
  if (!shard) return all.map(([s]) => s);
  const load = Array.from({ length: shard.of }, () => ({ weight: 0, scripts: [] }));
  for (const [s, w] of all) {
    const lightest = load.reduce((a, b) => (b.weight < a.weight ? b : a));
    lightest.weight += w;
    lightest.scripts.push(s);
  }
  return load[shard.n - 1].scripts;
}

function run(script) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [path.join(import.meta.dirname, script)], { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => out.push(d));
    p.on("error", (e) => out.push(Buffer.from(String(e.stack || e))));
    p.on("close", (code, signal) => resolve({ script, ok: code === 0, code: code ?? signal, ms: Date.now() - t0, out: Buffer.concat(out).toString() }));
  });
}

const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

async function main() {
  const opts = parse(process.argv.slice(2));
  const queue = plan(opts);
  if (opts.list) return console.log(queue.join("\n"));
  const t0 = Date.now();
  const results = [];
  console.log(`running ${queue.length} test scripts, ${Math.min(opts.jobs, queue.length)} at once${opts.shard ? ` (shard ${opts.shard.n}/${opts.shard.of})` : ""}`);
  const worker = async () => {
    for (let s; (s = queue.shift()); ) {
      const r = await run(s);
      results.push(r);
      process.stdout.write(`\n=== ${r.ok ? "ok  " : "FAIL"} ${r.script} (${secs(r.ms)}${r.ok ? "" : `, exit ${r.code}`})\n${r.out}`);
    }
  };
  await Promise.all(Array.from({ length: opts.jobs }, worker));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed in ${secs(Date.now() - t0)}:`);
  for (const r of [...results].sort((a, b) => b.ms - a.ms)) console.log(`  ${r.ok ? "ok  " : "FAIL"} ${secs(r.ms).padStart(7)}  ${r.script}`);
  process.exitCode = failed.length ? 1 : 0;
}

await main();
