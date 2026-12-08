// Reviewers the bridge runs itself (src/headless.mjs), with a stand-in for
// Antigravity's CLI (fake-agy.mjs): the broker in this process, real runs of
// src/headlessrun.mjs, other owners as their own processes, then the MCP
// tools of both sides.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-"));
Object.assign(process.env, {
  AGENT_REVIEW_BRIDGE_DIR: dir,
  AGENT_REVIEW_BRIDGE_PORT: "7483",
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"),
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1",
  AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1",
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
  AGENT_REVIEW_BRIDGE_AGY_BIN: path.resolve(import.meta.dirname, "fake-agy.mjs"),
  AGENT_REVIEW_BRIDGE_CLAUDE_BIN: path.resolve(import.meta.dirname, "fake-claude.mjs"),
  AGENT_REVIEW_BRIDGE_TEST_PATCH_GRACE: "1500",
});
fs.mkdirSync(path.join(dir, "config"));
fs.writeFileSync(path.join(dir, "config", "rules.md"), "RULE-FROM-THE-USER\n");
const { call, nextStep } = await import("../src/broker.mjs");
const { HEADLESS, pickModel } = await import("../src/headless.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const runs = () => (fs.existsSync(path.join(dir, "fake-agy.log")) ? fs.readFileSync(path.join(dir, "fake-agy.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const will = (mode, more = {}) => fs.writeFileSync(path.join(dir, "fake-agy.json"), JSON.stringify(typeof mode === "string" ? { mode, ...more } : mode));
const runDirs = () => fs.readdirSync(path.join(dir, "runs")).filter((n) => n !== "work");
async function until(fn, ms = 15_000, what = "") {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting ${what}`);
    await sleep(50);
  }
}
const about = (linkId, kinds = ["review-result", "failed"]) => state().messages.find((m) => m.linkId === linkId && kinds.includes(m.kind));
const answerTo = (linkId) => until(() => about(linkId), 15_000, `for the answer to ${linkId}`);
let n = 0;
const gemini = (model = "gemini-4-hydrogen-medium") => ({ app: "gemini", id: `gemini-${++n}`, model });
const C = { app: "claude", id: "claude-works" };
const G = { app: "openai", id: "gpt-works" };

// 1. one review and its next round, for either side: read-only settings, the
// user's rules and the bridge's own words in the prompt, the same conversation
// resumed, nothing left behind
for (const P of [C, G]) {
  const R = gemini();
  will("changes");
  const a = await call("link_create", { primary: P, advisor: R, request: "Review A." });
  const res = await answerTo(a.id);
  assert.equal(res.decision, "changes_requested");
  assert.equal(res.from, "gemini");
  assert.match(res.text, /GEMINI-BLOCKER \(a\.js:3\): Fix it\./);
  assert.match(nextStep(res), new RegExp(`round_of="${a.id}"`));
  const first = runs().at(-1);
  assert.match(res.text, new RegExp(`Gemini reviewer \\(gemini-4-hydrogen-medium; open it in a terminal: agy --conversation ${first.conversation}\\)`), "says how to see it");
  assert.match(first.prompt, /^\[AGENT-REVIEW-BRIDGE\][\s\S]*RULE-FROM-THE-USER[\s\S]*Review A\.[\s\S]*You have no bridge_advise tool here/);
  assert.ok(first.args.includes("--sandbox") && !first.args.includes("--dangerously-skip-permissions"));
  assert.equal(first.settings.toolPermission, "proceed-in-sandbox");
  assert.ok(first.settings.permissions.deny.includes("write_file(*)") && !first.settings.permissions.allow.some((r) => r.startsWith("command")), "no allowed command: it could bypass the sandbox");
  for (const t of [os.tmpdir(), fs.realpathSync.native(os.tmpdir())]) assert.ok(first.settings.permissions.deny.includes(`write_file(${t})`), "a project in a temp folder can't be written to either");
  assert.ok(!first.args.includes("--add-dir"), "the project's own hooks and agent rules don't load");
  assert.match(first.agent, /^tools: \[read_file, run_command, search_web, finish\]$/m, "no subagents or writing tools");
  assert.match(first.prompt, /You may also search the web/);
  assert.deepEqual(fs.readdirSync(first.cwd, { recursive: true }).length, 3, "started in a folder with nothing but that agent's file");
  will("approved");
  const b = await call("link_continue", { primary: P, roundOf: a.id, request: "Fixed." });
  assert.equal((await answerTo(b.id)).decision, "approved");
  assert.equal(runs().at(-1).resumed, first.conversation, "round 2 in the same conversation");
  await until(() => runDirs().length === 0, 5000, "for the run folders to go");
}
console.log("1 a Gemini reviewer, from either side: one round and the next in the same conversation, read-only, with the user's rules; its run folders go");

// 1a. should_fix: asked for, and carried into the answer; an answer without
// the field (as test 1's approvals are) still counts
{
  will("shouldfix");
  const a = await call("link_create", { primary: C, advisor: gemini(), request: "Review." });
  const res = await answerTo(a.id);
  assert.equal(res.decision, "approved");
  assert.match(res.text, /Should fix \(in this change, or say why not; doesn't block approval\):\n- GEMINI-SHOULD \(a\.js:5\): Handle the empty case\./);
  assert.match(runs().at(-1).prompt, /decision, note, blocking, should_fix and nits/);
  // should_fix given but null: refused like any malformed answer, and told as a failure
  will("nullshould");
  const b = await call("link_create", { primary: C, advisor: gemini(), request: "Review." });
  const bad = await answerTo(b.id);
  assert.equal(bad.kind, "failed");
  assert.match(bad.text, /a field is missing or malformed/);
  assert.equal(state().links[b.id].active, false, "the review doesn't stay open");
}
console.log("1a a Gemini reviewer's should_fix items reach the requester; answers without them still count");

// 1c. the cleanup: each conversation the bridge started is on record, and
// `agy conversations clean` deletes it; one already gone counts as gone
{
  const { madeOf } = await import("../src/made.mjs");
  const { runCleanup } = await import("../src/cleanup.mjs");
  const ids = madeOf("gemini-cli").map((m) => m.id);
  assert.ok(ids.length >= 2 && ids.every((id) => runs().some((r) => r.conversation === id)), "every conversation it started is on record");
  fs.writeFileSync(path.join(dir, "fake-agy-gone.json"), JSON.stringify([ids[1]]));
  const out = await runCleanup([`gemini-cli:${ids[0]}`, `gemini-cli:${ids[1]}`], { prefix: "x" });
  assert.deepEqual(out.map((o) => o.outcome), ["deleted", "gone"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "fake-agy-cleaned.json"), "utf8")), [ids[0]]);
  assert.ok(!madeOf("gemini-cli").some((m) => ids.slice(0, 2).includes(m.id)), "both leave the record");
}
console.log("1c the cleanup: the headless reviewer's conversations are on record; agy clean deletes one, an already gone one counts as gone");

// 1b. web search: on unless the user turned it off, from the next review on. A
// conversation keeps its tools, so a change starts a new one
{
  const file = path.join(dir, "config", "config.json");
  will("approved");
  const R = gemini();
  for (const [config, on, resumes] of [["{}", true, false], ['{ "geminiWebSearch": "maybe" }', true, true], ['{ "geminiWebSearch": "off" }', false, false], ['{ "geminiWebSearch": false }', false, true], ['{ "geminiWebSearch": "on" }', true, false], ["not json", true, true]]) {
    fs.writeFileSync(file, config);
    const before = runs().at(-1)?.conversation;
    await answerTo((await call("link_create", { primary: C, advisor: R, request: "Review." })).id);
    const { agent, prompt, resumed } = runs().at(-1);
    assert.equal(/^tools: .*search_web/m.test(agent), on, config);
    assert.equal(/search the web/.test(prompt), on, config);
    assert.equal(resumed, resumes ? before : null, config);
  }
  fs.rmSync(file);
  console.log("1b web search is on by default and off with the user's setting, from the next review on, in a conversation started that way");
}

// 2. no answer is never an approval: agy repeats the last one under SUCCESS
// when a turn ends silently; errors, a quota and an inconsistent verdict are
// told with their reason, and the same reviewer can be asked again
{
  const R = gemini();
  will("approved");
  const ok = await call("link_create", { primary: C, advisor: R, request: "Review." });
  assert.equal((await answerTo(ok.id)).decision, "approved");
  for (const [mode, why] of [["silent", /ended without an answer: jetski: no output produced/], ["error", /something broke/], ["quota", /RESOURCE_EXHAUSTED/], ["garbage", /ended without an answer/], ["crash", /failed after it answered \(exit code 1\)/], ["malformed", /couldn't be used \(a field is missing or malformed/], ["finding", /a field is missing or malformed/], ["inconsistent", /couldn't be used \(an approval can't have must-fix items/]]) {
    will(mode);
    const l = await call("link_create", { primary: C, advisor: R, request: `Review (${mode}).` });
    const res = await answerTo(l.id);
    assert.equal(res.kind, "failed", mode);
    assert.match(res.text, why);
    assert.match(res.text, /agy --conversation/, "a failure says how to look at it too");
    assert.equal(state().links[l.id].decision, "failed");
    will("approved");
    const again = await call("link_continue", { primary: C, roundOf: l.id, request: "Again." });
    assert.equal((await answerTo(again.id)).decision, "approved", `asked again after ${mode}`);
  }
  // as one of several: the group is settled too
  will("malformed");
  const S = { app: "openai", id: "gpt-beside" };
  const a = await call("link_create", { primary: C, advisor: S, request: "Both.", also: [{ advisor: R }] });
  await call("advise", { endpoint: S, requestId: state().messages.find((m) => m.linkId === a.id && m.kind === "review-request").id, decision: "approved" });
  assert.equal((await answerTo(a.id)).decision, "failed");
  console.log("2 a silent turn (the previous approval repeated under SUCCESS), an error, a quota, garbage, an approval from a command that then fails, a malformed and an inconsistent verdict are failures, told with the reason; asked again, it answers");
}

// 3. auto mode with a ChatGPT reviewer and Gemini: both must approve, and the
// next round goes to both, each told what the other said
{
  const P = { app: "claude", id: "claude-two" };
  const S = { app: "openai", id: "gpt-sol" };
  const R = gemini("gemini-4-neon-high");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-work-"));
  await call("auto_set", { endpoint: P, on: true, reviewer: S, extra: [{ endpoint: R }], paths: [{ path: work, fp: "v0", head: null }] });
  const slot = state().auto[`claude:${P.id}`].extra[0].slot;
  const approved = () => state().auto[`claude:${P.id}`].paths[work].approved;
  const req = (id) => state().messages.find((m) => m.linkId === id && m.kind === "review-request").id;
  will("approved");
  const a = await call("link_create", { primary: P, advisor: S, request: "Step.", reqPaths: [{ path: work, fp: "v1", head: null }], also: [{ advisor: R, autoExtra: slot }], autoMain: S });
  await until(() => state().links[a.group[1].id].decision === "approved");
  assert.equal(about(a.id), undefined, "Gemini's approval alone: no result yet");
  assert.equal(approved(), "v0", "and nothing approved");
  await call("advise", { endpoint: S, requestId: req(a.id), decision: "changes_requested", blocking: [{ title: "SOL-BLOCKER" }] });
  const res = await answerTo(a.id);
  assert.equal(res.decision, "changes_requested");
  assert.match(res.text, /SOL-BLOCKER[\s\S]*the Gemini reviewer \(gemini-4-neon-high; open it in a terminal: agy --conversation [\w-]+\)[\s\S]*Fine by Gemini/);
  const info = await call("round_info", { primary: P, roundOf: a.id });
  assert.match(info.group[1].previous.others[0].text, /SOL-BLOCKER/);
  const b = await call("link_continue", { primary: P, roundOf: a.id, requests: Object.fromEntries(info.group.map((g) => [g.roundOf, "Fixed."])), reqPaths: [{ path: work, fp: "v2", head: null }] });
  await call("advise", { endpoint: S, requestId: req(b.id), decision: "approved" });
  assert.equal((await answerTo(b.id)).decision, "approved");
  assert.equal(approved(), "v2");
  const mine = runs().filter((r) => r.model === "gemini-4-neon-high");
  assert.equal(mine.length, 2);
  assert.equal(mine[1].resumed, mine[0].conversation);
  // Gemini without an answer: nothing approved
  will("silent");
  const c = await call("link_create", { primary: P, advisor: S, request: "Step 2.", reqPaths: [{ path: work, fp: "v3", head: null }], also: [{ advisor: R, autoExtra: slot }], autoMain: S });
  await call("advise", { endpoint: S, requestId: req(c.id), decision: "approved" });
  assert.equal((await answerTo(c.id)).decision, "failed");
  assert.equal(approved(), "v2");
  // a message goes to the ChatGPT reviewer, never to Gemini
  assert.deepEqual((await call("send_target", { endpoint: P })).to, S);
  await call("auto_set", { endpoint: P, on: true, reviewer: R, extra: [] });
  await assert.rejects(call("send_target", { endpoint: P }), /the Gemini reviewer only answers review requests/);
  await call("auto_set", { endpoint: P, on: false });
  fs.rmSync(work, { recursive: true, force: true });
  console.log("3 auto mode with ChatGPT and Gemini: approved only once both approve, the next round to both with the other's points, Gemini's in its own conversation; messages never go to Gemini");
}

// 4. one run at a time per reviewer (it is one conversation); closing a
// review ends its run, and the next one starts only then
{
  const R = gemini();
  will("approved", { ms: 1200 });
  const before = runs().length;
  const [a, b] = [await call("link_create", { primary: C, advisor: R, request: "First." }), await call("link_create", { primary: C, advisor: R, request: "Second." })];
  await until(() => runs().length === before + 1);
  await sleep(400);
  assert.equal(runs().length, before + 1, "the second waits");
  await answerTo(a.id);
  assert.equal((await answerTo(b.id)).decision, "approved");
  assert.equal(runs().at(-1).resumed, runs().at(-2).conversation);

  will("approved", { ms: 60_000 });
  const c = await call("link_create", { primary: C, advisor: R, request: "Closed meanwhile." });
  const run = await until(() => runs().length === before + 3 && runs().at(-1));
  await call("link_close", { linkId: c.id });
  const alive = () => {
    try {
      return process.kill(run.pid, 0);
    } catch {
      return false;
    }
  };
  await until(() => !alive(), 10_000, "for the closed review's run to end");
  assert.equal(about(c.id), undefined, "nothing told: the requester closed it");
  will("approved");
  const d = await call("link_create", { primary: C, advisor: R, request: "After." });
  assert.equal((await answerTo(d.id)).decision, "approved");
  console.log("4 one run at a time per reviewer; a closed review's run is ended, and the next goes on in the same conversation");
}

// 5. the time limit, and a command that isn't there
{
  will("approved", { ms: 60_000 });
  process.env.AGENT_REVIEW_BRIDGE_TEST_RUN_LIMIT = "800";
  const a = await call("link_create", { primary: C, advisor: gemini(), request: "Slow." });
  const res = await answerTo(a.id);
  assert.match(res.text, /no answer within/);
  will("late");
  process.env.AGENT_REVIEW_BRIDGE_TEST_RUN_LIMIT = "2000";
  const late = await answerTo((await call("link_create", { primary: C, advisor: gemini(), request: "Answers, then hangs." })).id);
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_RUN_LIMIT;
  assert.equal(late.kind, "failed", "an approval from a command that had to be ended");
  assert.match(late.text, /no answer within/);
  const bin = process.env.AGENT_REVIEW_BRIDGE_AGY_BIN;
  process.env.AGENT_REVIEW_BRIDGE_AGY_BIN = path.join(dir, "not-there");
  const b = await call("link_create", { primary: G, advisor: gemini(), request: "No CLI." });
  assert.match((await answerTo(b.id)).text, /couldn't be started \(Gemini reviews need Google's Antigravity CLI/);
  process.env.AGENT_REVIEW_BRIDGE_AGY_BIN = bin;
  console.log("5 a run past its time limit is ended and told; a missing CLI is told with how to install it");
}

// 6. every turn reviewed on its own, by Gemini: an approval is a note, changes
// requested wake the chat
{
  const P = { app: "claude", id: "claude-every" };
  await call("auto_set", { endpoint: P, on: true, reviewer: gemini(), everyTurn: true });
  const turn = async (text) => {
    await call("turn_start", { endpoint: P, turnId: text, prompt: `Do ${text}`, user: true, at: Date.now() });
    await call("turn_end", { endpoint: P, turnId: text, lastMessage: `Done ${text}`, cwd: dir, at: Date.now() });
  };
  will("approved");
  await turn("one");
  await until(() => state().notes.some((x) => x.to.id === P.id && /Your reviewer approved the turn/.test(x.text)));
  will("changes");
  await turn("two");
  const woken = await until(() => state().messages.find((m) => m.toEndpoint.id === P.id && m.kind === "review-result"));
  assert.match(woken.text, /GEMINI-BLOCKER[\s\S]*agy --conversation/);
  await call("auto_set", { endpoint: P, on: false });
  console.log("6 every turn reviewed by Gemini: an approval as a note, changes requested wake the chat");
}

// 7. the owner goes away while a review is out (each in a data dir of its
// own, with short watch times): whenever that is, the request is run exactly
// once, and the next owner takes the answer
{
  const owner = (d, body, more = {}) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", `const b = await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)}); const fs = await import("node:fs"); const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); ${body}; process.exit(0);`], {
      env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7484", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02", ...more },
      encoding: "utf8",
      timeout: 30_000,
    });
  const ask = `await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: { app: "gemini", id: "g", model: null }, request: "Review." }); await sleep(300)`;
  const wait = `for (let i = 0; i < 200; i++) { await b.call("ping"); if (JSON.parse(fs.readFileSync(b.STATE_FILE, "utf8")).messages.some((m) => ["review-result", "failed"].includes(m.kind))) break; await sleep(100); }`;
  for (const [when, more, then] of [["before", { AGENT_REVIEW_BRIDGE_TEST_RUN_DIES: "before" }], ["after", { AGENT_REVIEW_BRIDGE_TEST_RUN_DIES: "after" }], ["before, and the next one once it gave that run up", { AGENT_REVIEW_BRIDGE_TEST_RUN_DIES: "before" }, "given up"], ["after, its run slow to start", { AGENT_REVIEW_BRIDGE_TEST_RUN_DIES: "after", AGENT_REVIEW_BRIDGE_TEST_RUN_LATE: "2500" }], ["while it runs", {}]]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-owner-"));
    fs.writeFileSync(path.join(d, "fake-agy.json"), JSON.stringify({ mode: "approved", ms: 1500 }));
    const gone = owner(d, ask, more);
    assert.equal(gone.status, more.AGENT_REVIEW_BRIDGE_TEST_RUN_DIES ? 9 : 0, gone.stderr);
    if (then) assert.equal(owner(d, wait, { AGENT_REVIEW_BRIDGE_TEST_RUN_DIES: then }).status, 9);
    const next = owner(d, wait);
    assert.equal(next.status, 0, next.stderr);
    const s = JSON.parse(fs.readFileSync(path.join(d, "state.json"), "utf8"));
    const told = s.messages.filter((m) => ["review-result", "failed"].includes(m.kind));
    assert.deepEqual(told.map((m) => m.decision), ["approved"], `owner gone ${when}: ${JSON.stringify(told)}`);
    if (more.AGENT_REVIEW_BRIDGE_TEST_RUN_LATE) await sleep(2500); // the slow one has come to it by now
    const started = fs.readFileSync(path.join(d, "fake-agy.log"), "utf8").trim().split("\n");
    assert.equal(started.length, 1, `owner gone ${when}: started once`);
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  // a process that starts late, its run given up meanwhile, starts nothing
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-late-"));
  fs.writeFileSync(path.join(d, "claim"), "given up");
  fs.writeFileSync(path.join(d, "run.json"), JSON.stringify({ bin: process.env.AGENT_REVIEW_BRIDGE_AGY_BIN, args: [], cwd: d, limit: 1000 }));
  execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../src/headlessrun.mjs"), d]);
  assert.ok(!fs.existsSync(path.join(d, "out")));
  fs.rmSync(d, { recursive: true, force: true });
  execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../src/headlessrun.mjs"), d]);
  assert.ok(!fs.existsSync(d), "nor one whose folder is gone");
  // what an owner that went away left behind goes with no review open
  fs.mkdirSync(path.join(dir, "runs", "left-behind"));
  fs.mkdirSync(path.join(dir, "runs", "gone-half"));
  await until(() => runDirs().length === 0, 10_000, "for left run folders to go");
  console.log("7 the owner gone before the run started, right after, or while it ran: run once, the next owner takes the answer; a run given up never starts late");

  // 7a patch files with no run folder at all (a review that stopped before
  // any run): an old one no review has goes; an open review's, and one still
  // waiting for its review's link, stay
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-patches-"));
    const patch = (name) => path.join(d, "patches", name);
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    for (const name of ["orphan", "open", "fresh"]) {
      fs.mkdirSync(patch(name), { recursive: true });
      fs.writeFileSync(path.join(patch(name), "1-x.patch"), "diff\n");
      if (name !== "fresh") fs.utimesSync(patch(name), hourAgo, hourAgo);
    }
    const make = `await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: { app: "openai", id: "t" }, request: "Review.", patch: "open" })`;
    const wait = `for (let i = 0; i < 200 && fs.existsSync(${JSON.stringify(patch("orphan"))}); i++) { await b.call("ping"); await sleep(50); }`;
    const r = owner(d, `${make}; ${wait}`, { AGENT_REVIEW_BRIDGE_TEST_PATCH_GRACE: "600000" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(d, "runs")), "no run folder");
    assert.ok(!fs.existsSync(patch("orphan")), "an old one no review has goes");
    assert.ok(fs.existsSync(patch("open")), "an open review's stays, however old");
    assert.ok(fs.existsSync(patch("fresh")), "one within its grace stays");
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    console.log("7a with no run folder: an old orphan patch goes, an open review's and a fresh one stay");
  }

  // 7b a patches or runs folder that can't be listed (here a file in its
  // place: the same failure as one gone meanwhile or with no access) doesn't
  // stop the owner; once it's a folder again, the next sweeps clear it
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-unlisted-"));
    const at = (...p) => JSON.stringify(path.join(d, ...p));
    for (const f of ["patches", "runs"]) fs.writeFileSync(path.join(d, f), "not a folder\n");
    const make = `await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: { app: "openai", id: "t" }, request: "Review.", patch: "open" })`;
    const ticks = `for (let i = 0; i < 20; i++) { await b.call("ping"); await sleep(50); }`;
    const hourAgo = `new Date(Date.now() - 60 * 60_000)`;
    const fix =
      `for (const f of [${at("patches")}, ${at("runs")}]) fs.rmSync(f);` +
      `for (const p of [${at("patches", "orphan")}, ${at("patches", "open")}, ${at("patches", "fresh")}, ${at("runs", "left-behind")}]) fs.mkdirSync(p, { recursive: true });` +
      `for (const p of [${at("patches", "orphan")}, ${at("patches", "open")}]) fs.utimesSync(p, ${hourAgo}, ${hourAgo})`;
    const wait = `for (let i = 0; i < 200 && (fs.existsSync(${at("patches", "orphan")}) || fs.existsSync(${at("runs", "left-behind")})); i++) { await b.call("ping"); await sleep(50); }`;
    const r = owner(d, `${make}; ${ticks}; ${fix}; ${wait}`, { AGENT_REVIEW_BRIDGE_TEST_PATCH_GRACE: "600000" });
    assert.equal(r.status, 0, `the owner kept running: ${r.stderr}`);
    assert.ok(!fs.existsSync(path.join(d, "patches", "orphan")), "an old orphan patch goes once its folder can be listed");
    assert.ok(!fs.existsSync(path.join(d, "runs", "left-behind")), "a left run folder goes too");
    assert.ok(fs.existsSync(path.join(d, "patches", "open")), "an open review's stays");
    assert.ok(fs.existsSync(path.join(d, "patches", "fresh")), "one within its grace stays");
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    console.log("7b patches and runs that can't be listed don't stop the owner; once they can, the sweeps clear them as before");
  }
}

// 8. models: a slug or name in full, the model with the effort apart (high
// unless given), refused with the list otherwise
{
  const list = await HEADLESS.gemini.models(process.env.AGENT_REVIEW_BRIDGE_AGY_BIN);
  assert.equal(list.length, 4, "only Gemini's own");
  for (const [model, effort, slug] of [["gemini-4-neon-high", undefined, "gemini-4-neon-high"], ["Gemini 4 Neon (Medium)", undefined, "gemini-4-neon-medium"], ["gemini-4-neon", "medium", "gemini-4-neon-medium"], ["neon", undefined, "gemini-4-neon-high"], ["Hydrogen", "Medium", "gemini-4-hydrogen-medium"], ["gemini-4-neon-high", "high", "gemini-4-neon-high"]])
    assert.equal(pickModel(list, model, effort).slug, slug, `${model} ${effort}`);
  for (const [model, effort] of [["gemini-5", undefined], ["neon", "xhigh"], ["gemini-4-neon-high", "medium"], [undefined, "high"], ["4", undefined]]) assert.match(pickModel(list, model, effort).refused, /isn't one it offers\. Available: gemini-4-neon-high/, `${model} ${effort}`);
  console.log("8 models: slug, name, or model and effort apart; others refused with the list");
}

// 9. over MCP, from both sides: an explicit Gemini is neither taken for a
// ChatGPT chat nor for a join code, and auto mode's reviewers stay as they
// are; as one of auto mode's reviewers it is kept, with its context
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-repo-"));
  const connect = async (side, more = {}) => {
    const c = new Client({ name: `headless-${side}`, version: "0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs"), "--side", side], env: { ...process.env, ...more }, stderr: "ignore" }));
    return c;
  };
  const claude = await connect("claude", { CLAUDE_CODE_SESSION_ID: "claude-mcp", CLAUDE_PROJECT_DIR: repo, CLAUDE_CONFIG_DIR: path.join(dir, "claude") });
  const openai = await connect("openai");
  const thread = { threadId: "gpt-mcp", sessionId: "gpt-mcp" };
  const made = () => (fs.existsSync(path.join(dir, "fake-threads.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "fake-threads.json"), "utf8")).length : 0);
  for (const [P, c, _meta] of [[{ app: "claude", id: "claude-mcp" }, claude, undefined], [{ app: "openai", id: "gpt-mcp" }, openai, thread]]) {
    const tool = async (name, args) => {
      const r = await c.callTool({ name, arguments: args, ...(_meta && { _meta }) });
      return { text: r.content.map((x) => x.text).join("\n"), is: r.structuredContent, isError: r.isError };
    };
    const auto = () => state().auto[`${P.app}:${P.id}`];
    const threads = made();
    will("approved");
    // once, without auto mode
    const one = await tool("bridge_review", { reviewer: "gemini", model: "hydrogen", effort: "medium", request: "Look at this.", paths: [repo] });
    assert.match(one.text, /sent to the Gemini reviewer \(gemini-4-hydrogen-medium\), which the bridge runs/);
    assert.equal((await answerTo(one.is.id)).decision, "approved");
    // refused with nothing made
    const links = Object.keys(state().links).length;
    for (const args of [{ reviewer: "gemini", model: "gemini-9" }, { reviewer: "gemini", thread_id: "x" }, { reviewer: "openai", also: [{ reviewer: "gemini", model: "gemini-9" }] }]) assert.match((await tool("bridge_review", { request: "x", paths: [repo], ...args })).text, /^Nothing was sent: (Gemini: model "gemini-9" isn't one it offers|thread_id names a chat in an app)/);
    assert.match((await tool("bridge_auto", { on: true, also: [{ reviewer: "gemini", model: "gemini-9" }] })).text, /^Nothing changed: Gemini: model "gemini-9"/);
    assert.equal(Object.keys(state().links).length, links);
    assert.ok(!auto()?.on);
    // auto mode that takes its reviewer by code, none yet: no code comes of it
    await tool("bridge_auto", { on: true, reviewer: "join", every_turn: false, paths: [repo] });
    const byCode = await tool("bridge_review", { reviewer: "gemini", request: "Just this.", paths: [repo] });
    assert.match(byCode.text, /sent to the Gemini reviewer \(its default model\)/);
    assert.equal(auto().reviewer, null, "auto mode still waits for its own reviewer");
    await answerTo(byCode.is.id);
    // auto mode with a ChatGPT reviewer: it stays
    await tool("bridge_auto", { on: true, thread_id: "gpt-kept" });
    const other = await tool("bridge_review", { reviewer: "gemini", request: "And this.", paths: [repo] });
    assert.deepEqual(auto().reviewer, { app: "openai", id: "gpt-kept" });
    assert.ok(!other.is.group);
    await answerTo(other.is.id);
    // Gemini as one of auto mode's reviewers, then as the only one
    const two = await tool("bridge_auto", { on: true, also: [{ reviewer: "gemini", model: "neon", effort: "high" }] });
    assert.match(two.text, /Extra reviewers: the Gemini reviewer \(gemini-4-neon-high\)\. Each review goes to all 2/);
    const both = await tool("bridge_review", { request: "A step.", paths: [repo] });
    assert.match(both.text, /It also goes to 1 more reviewer \(the Gemini reviewer \(gemini-4-neon-high\)/);
    assert.deepEqual(both.is.group.map((g) => g.advisor.app), ["openai", "gemini"]);
    await tool("bridge_unlink", {});
    const main = await tool("bridge_auto", { on: true, reviewer: "gemini", model: "neon", also: [] });
    assert.match(main.text, /with Gemini reviewer \(gemini-4-neon-high\) as the reviewer/);
    const id = auto().reviewer.id;
    await tool("bridge_auto", { on: true, reviewer: "gemini", model: "neon" });
    assert.equal(auto().reviewer.id, id, "asked for again, it stays, with its context");
    await tool("bridge_auto", { on: true, new_reviewer: true });
    assert.ok(auto().reviewer.app === "gemini" && auto().reviewer.id !== id && auto().reviewer.model === "gemini-4-neon-high", "a new one, of the same kind and model");
    will("changes");
    const step = await tool("bridge_review", { request: "Another step.", paths: [repo] });
    assert.match(step.text, /sent to auto mode's reviewer, the Gemini reviewer/);
    await answerTo(step.is.id);
    will("approved");
    const round = await tool("bridge_review", { round_of: step.is.id, request: "Fixed.", paths: [repo] });
    assert.match(round.text, /Round 2 .*the Gemini reviewer \(gemini-4-neon-high\)/);
    assert.equal((await answerTo(round.is.id)).decision, "approved");
    assert.ok(auto().paths[fs.existsSync(repo) && Object.keys(auto().paths).find((p) => p.includes(path.basename(repo)))].approved);
    const result = about(round.is.id);
    for (const args of [{ text: "Why?" }, { text: "Why?", reply_to: result.id }]) {
      const sent = await tool("bridge_send", args);
      assert.ok(sent.isError);
      assert.match(sent.text, /only answers review requests/);
    }
    assert.equal(made(), threads, "no ChatGPT chat was made for any of it");
    await tool("bridge_auto", { on: false });
  }
  await claude.close();
  await openai.close();
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("9 over MCP from both sides: Gemini once, beside auto mode's reviewers (which stay), as one of them and as the only one; unknown models refused with nothing made");
}

// 10. Claude Code run by the bridge, over MCP: it has no shell, so wherever it
// is among the reviewers (the main one, in `also`, a group's next round) the
// request names patch files with the complete changes, there when it runs;
// the outer Claude session's variables don't reach it; it can't review every
// turn; the patch files go once the review is closed
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-repo-"));
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  g("init", "-q");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.js"), "old\n");
  g("add", ".");
  g("commit", "-qm", "base");
  fs.writeFileSync(path.join(repo, "a.js"), Array.from({ length: 4000 }, (_, i) => `line ${i}`).join("\n") + "\nLAST-LINE\n");
  const c = new Client({ name: "headless-claude-code", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs"), "--side", "openai"], env: process.env, stderr: "ignore" }));
  const _meta = { threadId: "gpt-cc", sessionId: "gpt-cc" };
  const tool = async (name, args) => {
    const r = await c.callTool({ name, arguments: args, _meta });
    return { text: r.content.map((x) => x.text).join("\n"), is: r.structuredContent };
  };
  const ran = () => (fs.existsSync(path.join(dir, "fake-claude.log")) ? fs.readFileSync(path.join(dir, "fake-claude.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const whole = (run) => run.patches.length === 1 && run.patches[0].text?.includes("+LAST-LINE") && !run.patches[0].text.includes("truncated");
  process.env.CLAUDE_CODE_SESSION_ID = "the-outer-session"; // as when the broker runs inside a Claude Code session
  will("approved");
  // the main reviewer
  const one = await tool("bridge_review", { reviewer: "claude-code", effort: "high", request: "Check.", paths: [repo] });
  assert.match(one.text, /sent to the Claude Code reviewer \(its default model; effort high\), which the bridge runs/);
  assert.equal((await answerTo(one.is.id)).decision, "approved");
  let run = ran().at(-1);
  assert.ok(whole(run), "the whole patch, there when it ran");
  assert.equal(run.sessionVar, null, "the outer session's variables left out");
  assert.equal(run.args[run.args.indexOf("--effort") + 1], "high");
  assert.ok(state().links[one.is.id].patch);
  // in `also`, beside a Gemini reviewer, and the group's next round
  fs.writeFileSync(path.join(dir, "fake-claude.json"), JSON.stringify({ decision: "changes_requested" }));
  const group = await tool("bridge_review", { reviewer: "gemini", also: [{ reviewer: "claude-code" }], request: "Both.", paths: [repo] });
  assert.deepEqual(group.is.group.map((m) => m.advisor.app), ["gemini", "claude-code"]);
  await answerTo(group.is.id);
  assert.ok(whole(ran().at(-1)), "in also");
  assert.ok(runs().at(-1).prompt.includes(ran().at(-1).patches[0].path), "the other reviewer's request names it too");
  // its next round refused after its patch files were written (Claude Code
  // can't run now): they go with the request at once, an open review's stay
  const patches = () => (fs.existsSync(path.join(dir, "patches")) ? fs.readdirSync(path.join(dir, "patches")).sort() : []);
  const before = patches();
  const noHistory = new Client({ name: "headless-claude-code-no-history", version: "0" });
  await noHistory.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs"), "--side", "openai"], env: { ...process.env, CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1" }, stderr: "ignore" }));
  const refused = await noHistory.callTool({ name: "bridge_review", arguments: { round_of: group.is.id, request: "Again.", paths: [repo] }, _meta });
  assert.match(refused.content.map((x) => x.text).join("\n"), /^Nothing was sent: Claude reviews need sessions they can resume, and CLAUDE_CODE_SKIP_PROMPT_HISTORY/);
  assert.ok(patches().every((p) => before.includes(p)), "its patch files gone");
  assert.ok(Object.values(state().links).every((l) => !l.active || !l.patch || patches().includes(l.patch)), "an open review's kept");
  await noHistory.close();
  fs.writeFileSync(path.join(dir, "fake-claude.json"), JSON.stringify({ decision: "approved" }));
  const next = await tool("bridge_review", { round_of: group.is.id, request: "Fixed.", paths: [repo] });
  await answerTo(next.is.id);
  run = ran().at(-1);
  assert.ok(whole(run), "in the next round");
  assert.equal(run.resumed, ran().at(-2).session, "the same session resumed");
  assert.ok(!(await call("cleanup_protected", { endpoint: { app: "openai", id: "gpt-cc" } })).geminiCli.includes(run.resumed), "claude-code session isn't listed as headless Gemini");
  assert.ok(!fs.existsSync(path.join(dir, "made", "claude-code")), "claude-code session isn't recorded in made/");
  // a reviewer that has a shell alone: no patch file
  const plain = await tool("bridge_review", { reviewer: "gemini", request: "Alone.", paths: [repo] });
  assert.equal(state().links[plain.is.id].patch, undefined);
  await answerTo(plain.is.id);
  // every turn: refused, nothing changed
  const every = await tool("bridge_auto", { on: true, reviewer: "claude-code", every_turn: true, paths: [repo] });
  assert.match(every.text, /^Nothing changed: Claude Code, run by the bridge, has no shell/);
  assert.ok(!state().auto?.["openai:gpt-cc"]?.on);
  // the broker refuses it too, from any caller
  await assert.rejects(call("auto_set", { endpoint: { app: "openai", id: "gpt-cc-direct" }, on: true, everyTurn: true, reviewer: { app: "claude-code", id: "cc-direct" } }), /can't review every turn/);
  // closed reviews: their patch files go
  await until(() => !fs.existsSync(path.join(dir, "patches")) || fs.readdirSync(path.join(dir, "patches")).length === 0, 15_000, "for the patch files to go");
  delete process.env.CLAUDE_CODE_SESSION_ID;
  await c.close();
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("10 Claude Code run by the bridge: the whole changes as patch files as the main reviewer, in also and the next round; no outer session variables; not every turn; files gone after");
}

// 11. Codex run by the bridge (fake-codex.mjs), over MCP: its answer taken
// through an error it recovered from, read-only settings and git's
// safe.directory given, no patch file (it has a shell), the same thread
// resumed for the next round
{
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), '[windows]\nsandbox = "elevated"\n');
  Object.assign(process.env, { CODEX_HOME: codexHome, AGENT_REVIEW_BRIDGE_CODEX_BIN: path.resolve(import.meta.dirname, "fake-codex.mjs") });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-headless-repo-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "b.js"), "new\n");
  const c = new Client({ name: "headless-codex", version: "0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs"), "--side", "openai"], env: process.env, stderr: "ignore" }));
  const _meta = { threadId: "gpt-cx", sessionId: "gpt-cx" };
  const tool = async (name, args) => {
    const r = await c.callTool({ name, arguments: args, _meta });
    return { text: r.content.map((x) => x.text).join("\n"), is: r.structuredContent };
  };
  const ran = () => (fs.existsSync(path.join(dir, "fake-codex.log")) ? fs.readFileSync(path.join(dir, "fake-codex.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  fs.writeFileSync(path.join(dir, "fake-codex.json"), JSON.stringify({ decision: "changes_requested" }));
  const one = await tool("bridge_review", { reviewer: "codex", model: "gpt-x", effort: "high", request: "Check the Codex way.", paths: [repo] });
  assert.match(one.text, /sent to the Codex reviewer \(gpt-x; effort high\), which the bridge runs/);
  const first = await answerTo(one.is.id);
  assert.equal(first.decision, "changes_requested", "the answer, past the reconnect notice");
  let run = ran().at(-1);
  assert.equal(run.args[0], "exec");
  assert.ok(run.args.includes("--ignore-user-config") && run.args.includes('sandbox_mode="read-only"'));
  assert.equal(run.args[run.args.indexOf("-m") + 1], "gpt-x");
  assert.deepEqual(run.gitConfig, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" });
  assert.ok(run.prompt.includes("Check the Codex way.") && run.prompt.includes("plain shell commands"));
  assert.equal(state().links[one.is.id].patch, undefined, "it has a shell: no patch file");
  fs.writeFileSync(path.join(dir, "fake-codex.json"), JSON.stringify({ decision: "approved" }));
  const next = await tool("bridge_review", { round_of: one.is.id, request: "Fixed.", paths: [repo] });
  assert.equal((await answerTo(next.is.id)).decision, "approved");
  run = ran().at(-1);
  assert.equal(run.resumed, ran().at(-2).thread, "the same thread resumed");
  assert.equal(run.args[1], "resume");
  assert.ok(!(await call("cleanup_protected", { endpoint: { app: "openai", id: "gpt-cx" } })).geminiCli.includes(run.resumed), "headless codex thread isn't listed as headless Gemini");
  assert.ok(!fs.existsSync(path.join(dir, "made", "codex", `${run.resumed}.json`)), "headless codex thread isn't recorded in made/codex/");
  await c.close();
  for (const k of ["CODEX_HOME", "AGENT_REVIEW_BRIDGE_CODEX_BIN"]) delete process.env[k];
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("11 Codex run by the bridge: its answer past a recovered error, read-only settings and safe.directory, no patch file, the thread resumed");
}

await until(() => runDirs().length === 0, 10_000, "for every run folder to go");
console.log("headless tests passed");
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
process.exit(0);
