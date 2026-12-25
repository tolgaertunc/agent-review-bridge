// The Codex and Claude Code reviewers the bridge runs itself (src/headless.mjs),
// without running either: the command each run gets (first run and resume),
// how its output is read, what it needs before it runs, and the complete
// changes a reviewer with no shell gets as a patch file (src/request.mjs).

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-reviewers-"));
Object.assign(process.env, { AGENT_REVIEW_BRIDGE_DIR: path.join(dir, "data"), CODEX_HOME: path.join(dir, "codex") });
const { HEADLESS, runEnv, headlessBin, RUN_CWD, patchNeed } = await import("../src/headless.mjs");
const { reviewRequest, turnRequest, REQUEST_ROOM } = await import("../src/request.mjs");
const { resumeCommand } = await import("../src/shell.mjs");
const { withinBudget, baseline, REVIEW_SHELLS } = await import("../src/git.mjs");
const IS_WIN = process.platform === "win32";
const codex = HEADLESS.codex;
const claude = HEADLESS["claude-code"];
const at = (args, flag) => args[args.indexOf(flag) + 1];
const settings = (args) => args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));
const run = (name) => {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
fs.mkdirSync(process.env.CODEX_HOME);
const codexConfig = (text) => fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), text);
codexConfig('model = "x"\n[windows]\nsandbox = "elevated"\n[other]\nsandbox = "nope"\n');

try {
  const { REVIEWERS } = await import("../src/reviewers.mjs");
  const lines = fs.readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8").split(/\r?\n/);
  const header = lines.findIndex((line) => line.startsWith("| Value | Where the review runs |"));
  assert.notEqual(header, -1, "docs/reference.md must include the reviewer choices table");
  const documented = [];
  for (const row of lines.slice(header + 2)) {
    if (!row.startsWith("|")) break;
    const match = /^\| `([a-z-]+)` \|/.exec(row);
    assert.ok(match, `invalid reviewer choice row: ${row}`);
    documented.push(match[1]);
  }
  assert.deepEqual(documented.sort(), [...REVIEWERS].sort(), "reference must list each accepted reviewer exactly once");

  // 1 the environment of one run: names dropped (a trailing _ drops a whole
  // prefix), others added, the bridge's own left as it is
  {
    const base = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CONFIG_DIR: "c", PATH: "p" };
    assert.deepEqual(runEnv({ drop: ["CLAUDECODE", "CLAUDE_CODE_"], set: { A: "1" } }, base), { CLAUDE_CONFIG_DIR: "c", PATH: "p", A: "1" });
    assert.deepEqual(runEnv(undefined, base), base);
    assert.equal(base.CLAUDECODE, "1", "the bridge's own environment isn't changed");
    // kept names survive a dropped prefix; names compare in any case
    const user = { CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_USE_BEDROCK: "1", claude_code_git_bash_path: "g", Path: "p" };
    assert.deepEqual(runEnv({ drop: ["claude_code_"], keep: ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_GIT_BASH_PATH"] }, user), { CLAUDE_CODE_USE_BEDROCK: "1", claude_code_git_bash_path: "g", Path: "p" });
    // a set name replaces the same name in another case on Windows only
    assert.deepEqual(runEnv({ set: { PATH: "q" } }, { Path: "p" }), IS_WIN ? { PATH: "q" } : { Path: "p", PATH: "q" });
    console.log("1 a run's environment: dropped and added names, kept ones, any case, the bridge's own untouched");
  }

  // 2 Codex: the first run and a resume get the same isolation; the answer's
  // schema is strict; the model and effort as given
  {
    const first = codex.prepare(run("c1"), { prompt: "Review X.", answerId: "m1/a", model: "gpt-x", effort: "high", conversation: null });
    const again = codex.prepare(run("c2"), { prompt: "Round 2.", answerId: "m2/b", conversation: "thread-1" });
    for (const { args } of [first, again]) {
      assert.equal(args[0], "exec");
      for (const f of ["--json", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules"]) assert.ok(args.includes(f), f);
      const c = settings(args);
      for (const s of ['sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"', "project_doc_max_bytes=0"]) assert.ok(c.includes(s), s);
      assert.equal(c.includes('windows.sandbox="elevated"'), IS_WIN, "the user's own Windows sandbox, on Windows only");
      const off = args.flatMap((a, i) => (args[i - 1] === "--disable" ? [a] : []));
      assert.deepEqual(off.sort(), ["apps", "browser_use", "computer_use", "hooks", "image_generation", "multi_agent", "plugins"]);
      assert.ok(!args.some((a) => /dangerously|--add-dir|-s$|workspace-write|full-access"/.test(a)), "nothing that loosens it");
      assert.equal(args.at(-1), "-", "the prompt from stdin");
    }
    assert.ok(!first.args.includes("resume"));
    assert.equal(at(first.args, "-m"), "gpt-x");
    assert.ok(settings(first.args).includes('model_reasoning_effort="high"'));
    assert.equal(again.args[1], "resume");
    assert.equal(again.args.at(-2), "thread-1", "the conversation, before the prompt");
    assert.ok(!again.args.includes("-m") && !settings(again.args).some((s) => s.startsWith("model_reasoning_effort")));
    // a resume with its model and effort (as the broker passes them) keeps them
    const kept = codex.prepare(run("c2b"), { prompt: "Round 3.", answerId: "m2/c", model: "gpt-x", effort: "high", conversation: "thread-1" });
    assert.equal(kept.args[1], "resume");
    assert.equal(at(kept.args, "-m"), "gpt-x");
    assert.ok(settings(kept.args).includes('model_reasoning_effort="high"'));
    assert.equal(kept.args.at(-2), "thread-1");
    const schema = JSON.parse(fs.readFileSync(at(first.args, "--output-schema"), "utf8"));
    const strict = (s) => s.type === "object" || (Array.isArray(s.type) && s.type.includes("object")) ? s.additionalProperties === false && Object.keys(s.properties).every((k) => s.required.includes(k) && strict(s.properties[k])) : s.items ? strict(s.items) : true;
    assert.ok(strict(schema), "every property required, nothing else allowed");
    assert.deepEqual(schema.properties.request_id.enum, ["m1/a"]);
    assert.deepEqual(schema.properties.blocking.items.properties.line.type, ["integer", "null"]);
    assert.match(fs.readFileSync(path.join(dir, "c1", "stdin"), "utf8"), /^Review X\.\n\n\[AGENT-REVIEW-BRIDGE\][\s\S]*plain shell commands/);
    assert.deepEqual(first.env.set, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" });
    console.log("2 Codex: first run and resume isolated alike, a strict schema, model and effort as given");
  }

  // 3 Codex's output: the thread id, and the last agent message as the answer
  {
    const ok = { request_id: "m1/a", decision: "approved", note: "Fine.", blocking: [], should_fix: [], nits: [{ title: "t", detail: null, file: null, line: null }] };
    const lines = (...e) => e.map((x) => JSON.stringify(x)).join("\n");
    const started = { type: "thread.started", thread_id: "th-9" };
    const said = (text) => ({ type: "item.completed", item: { type: "agent_message", text } });
    let r = codex.read(lines(started, said("Looking."), said(JSON.stringify(ok)), { type: "turn.completed" }), "", "m1/a");
    assert.equal(r.conversation, "th-9");
    assert.equal(r.answer.decision, "approved");
    r = codex.read(lines(started, said(JSON.stringify({ ...ok, request_id: "m0/old" }))), "", "m1/a");
    assert.match(r.error, /ended without an answer/, "an answer to another request doesn't count");
    r = codex.read(lines(started, said(JSON.stringify(ok)), { type: "turn.failed", error: { message: "usage limit reached" } }), "", "m1/a");
    assert.match(r.error, /usage limit reached/, "a failed turn: no answer, with why");
    r = codex.read(lines(started, said("not json")), "boom", "m1/a");
    assert.match(r.error, /without an answer: boom/);
    r = codex.read(lines(started, said(JSON.stringify({ ...ok, blocking: "x" }))), "", "m1/a");
    assert.match(r.error, /couldn't be used/);
    // an error notice it recovered from doesn't undo the answer
    const reconnect = { type: "error", message: "Reconnecting... 1/5" };
    r = codex.read(lines(started, reconnect, said(JSON.stringify(ok)), { type: "turn.completed" }), "", "m1/a");
    assert.equal(r.answer?.decision, "approved", "a transient error, then the answer");
    r = codex.read(lines(started, reconnect), "", "m1/a");
    assert.match(r.error, /Reconnecting/, "no answer: the last error is why");
    // a failed turn without a message still fails
    for (const failed of [{ type: "turn.failed" }, { type: "turn.failed", error: { message: "" } }]) {
      r = codex.read(lines(started, said(JSON.stringify(ok)), failed), "", "m1/a");
      assert.match(r.error, /its turn failed/, JSON.stringify(failed));
      // nor does one hide the error before it
      r = codex.read(lines(started, { type: "error", message: "You've hit your usage limit." }, failed), "", "m1/a");
      assert.match(r.error, /usage limit/, `an error, then ${JSON.stringify(failed)}`);
    }
    assert.equal(codex.open("th-9"), resumeCommand(["codex", "resume"], "th-9"), "its conversation quoted");
    console.log("3 Codex's output: thread id, last message as the answer, only for this request, failures said, a recovered error isn't one");
  }

  // 4 Claude Code: file reading tools only, safe mode, nothing to approve, the
  // session's variables left out; its output read
  {
    const first = claude.prepare(run("k1"), { prompt: "Review Y.", answerId: "m3/c", model: "opus", effort: "max", conversation: null });
    const again = claude.prepare(run("k2"), { prompt: "Round 2.", answerId: "m4/d", conversation: "sess-1" });
    for (const { args, env } of [first, again]) {
      for (const f of ["-p", "--safe-mode", "--strict-mcp-config", "--no-chrome", "--disable-slash-commands"]) assert.ok(args.includes(f), f);
      assert.equal(at(args, "--permission-mode"), "dontAsk");
      assert.equal(at(args, "--permission-prompts"), "none");
      assert.equal(at(args, "--tools"), "Read,Grep,Glob");
      assert.equal(at(args, "--allowedTools"), "Read,Grep,Glob");
      assert.ok(!args.some((a) => /Bash|PowerShell|Write|Edit|bypass|dangerously/i.test(a)), "no shell or writing tool");
      assert.deepEqual(env.drop, ["CLAUDECODE", "CLAUDE_CODE_"]);
      // the user's own setup stays: every provider, its auth skips, the
      // account, TLS, the proxy, traffic turned off, a gateway's needs, the
      // output and thinking limits, the temp folder, Git Bash; the session's
      // own markers go, and so do skips that aren't the user's setup (names
      // as Claude Code documents them, and as a Desktop session sets them)
      const own = ["CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_SKIP_MANTLE_AUTH", "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH"];
      own.push("CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH", "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH", "CLAUDE_CODE_SKIP_AWS_CRED_CACHE", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_CERT_STORE", "CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_PROXY_RESOLVES_HOSTS");
      own.push("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION", "CLAUDE_CODE_DISABLE_STRUCTURED_OUTPUTS", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_DISABLE_THINKING");
      own.push("CLAUDE_CODE_TMPDIR", "TMPDIR", "TEMP", "MAX_THINKING_TOKENS", "CLAUDE_CODE_GIT_BASH_PATH");
      const session = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_HOST_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_DESKTOP_APP_VERSION"];
      session.push("CLAUDE_CODE_SKIP_PROMPT_HISTORY", "CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK");
      const kept = runEnv(env, Object.fromEntries([...own, ...session].map((k) => [k, "1"])));
      assert.deepEqual(Object.keys(kept).sort(), [...own].sort());
    }
    assert.equal(JSON.parse(at(first.args, "--json-schema")).properties.request_id.enum[0], "m3/c");
    assert.equal(at(first.args, "--model"), "opus");
    assert.equal(at(first.args, "--effort"), "max");
    assert.ok(!first.args.includes("--resume"));
    assert.equal(at(again.args, "--resume"), "sess-1");
    assert.match(fs.readFileSync(path.join(dir, "k1", "stdin"), "utf8"), /you have no shell[\s\S]*patch file/);
    const ok = { request_id: "m3/c", decision: "changes_requested", note: "n", blocking: [{ title: "b" }], should_fix: [], nits: [] };
    let r = claude.read(JSON.stringify({ type: "result", is_error: false, session_id: "sess-2", structured_output: ok }), "", "m3/c");
    assert.equal(r.conversation, "sess-2");
    assert.equal(r.answer.decision, "changes_requested");
    r = claude.read(JSON.stringify({ type: "result", is_error: true, session_id: "sess-2", result: "Credit balance too low" }), "", "m3/c");
    assert.match(r.error, /Credit balance too low/);
    r = claude.read(JSON.stringify({ type: "result", is_error: false, session_id: "s", structured_output: { ...ok, request_id: "m9/z" } }), "", "m3/c");
    assert.match(r.error, /without an answer/);
    // ended another way, without an answer: how, with its errors
    r = claude.read(JSON.stringify({ type: "result", is_error: false, subtype: "error_max_structured_output_retries", errors: ["schema not met"], session_id: "s" }), "stderr", "m3/c");
    assert.match(r.error, /without an answer: error_max_structured_output_retries: schema not met/);
    assert.match(claude.open("sess-2"), new RegExp(`claude --resume 'sess-2'`));
    assert.ok(claude.open("sess-2").includes(RUN_CWD()), "opened from the folder its sessions are kept by");
    console.log("4 Claude Code: file tools only, safe mode, nothing to approve, its session's variables left out; output read");
  }

  // 5 before a run: an effort it doesn't take is refused; a CLI without a flag
  // the isolation needs is refused, naming it; on Windows, Codex without a
  // known sandbox setting is refused
  {
    assert.deepEqual(codex.pick({ model: "m", effort: "ultra" }), { model: "m", effort: "ultra" });
    assert.match(codex.pick({ effort: "huge" }).refused, /effort "huge"[\s\S]*low, medium, high, xhigh, max, ultra/);
    assert.match(claude.pick({ effort: "ultra" }).refused, /Available: low, medium, high, xhigh, max/);
    assert.deepEqual(claude.pick({}), { model: null, effort: null });
    const fake = (name, help) => {
      const p = path.join(dir, `${name}.js`);
      fs.writeFileSync(p, `process.stdout.write(${JSON.stringify(help)});\n`);
      return p;
    };
    const full = "--ignore-user-config --ignore-rules --skip-git-repo-check --output-schema --disable --json";
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = fake("old-codex", full.replace("--ignore-rules ", ""));
    assert.match(headlessBin(codex).error, /old-codex\.js doesn't support --ignore-rules/);
    // a flag only as part of a longer one isn't there
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = fake("codex-json-schema", full.replace("--json", "--json-schema"));
    assert.match(headlessBin(codex).error, /doesn't support --json,/);
    // a help that prints nothing proves nothing either
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = fake("codex-silent", "");
    assert.match(headlessBin(codex).error, /codex-silent\.js couldn't be checked: [\s\S]*printed no help/);
    // a help that doesn't run proves nothing, and isn't kept: fixed, it passes
    const later = path.join(dir, "codex-later.js");
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = later;
    assert.match(headlessBin(codex).error, /codex-later\.js couldn't be checked/);
    fs.writeFileSync(later, `process.stdout.write(${JSON.stringify(full)});\n`);
    assert.equal(headlessBin(codex).error, undefined, "checked again once it runs");
    // one updated in place is checked again
    const inPlace = fake("codex-in-place", full.replace("--disable ", ""));
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = inPlace;
    assert.match(headlessBin(codex).error, /doesn't support --disable/);
    fs.writeFileSync(inPlace, `process.stdout.write(${JSON.stringify(full + " ")});\n`);
    assert.equal(headlessBin(codex).error, undefined, "the update is seen");
    // a help that ends with an error isn't taken, even listing every flag,
    // and isn't kept: the same file, once it ends well, is checked again
    const failing = path.join(dir, "help-fails");
    const flaky = path.join(dir, "codex-flaky.js");
    fs.writeFileSync(flaky, `process.stdout.write(${JSON.stringify(full)}); if (require("fs").existsSync(${JSON.stringify(failing)})) process.exitCode = 3;\n`);
    fs.writeFileSync(failing, "");
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = flaky;
    assert.match(headlessBin(codex).error, /codex-flaky\.js couldn't be checked: its `exec --help` failed \(exit code 3\)/);
    fs.rmSync(failing);
    assert.equal(headlessBin(codex).error, undefined, "checked again, not the failure kept");
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = fake("codex", full);
    if (IS_WIN) {
      assert.equal(headlessBin(codex).error, undefined, "a known sandbox value");
      codexConfig("[windows]\nsandbox = 'unelevated'\n");
      assert.equal(headlessBin(codex).error, undefined);
      codexConfig('[windows]\nsandbox = "something"\n');
      assert.match(headlessBin(codex).error, /set to "something"[\s\S]*doesn't know/);
      codexConfig('model = "x"\n');
      assert.match(headlessBin(codex).error, /isn't set up/);
      // TOML as people write it: a comment after the table, indentation, a
      // comment after the value, a dotted key outside any table
      for (const toml of ['[windows] # mine\n  sandbox = "elevated"  # set by Codex\n', 'windows.sandbox = "unelevated"\n[other]\nx = 1\n'])
        codexConfig(toml), assert.equal(headlessBin(codex).error, undefined, toml);
      codexConfig('[other]\nwindows.sandbox = "elevated"\n');
      assert.match(headlessBin(codex).error, /isn't set up/, "other.windows.sandbox isn't it");
      // an array of tables starts another table: what follows isn't [windows]'s
      codexConfig('[windows]\n[[windows.extra]]\nsandbox = "elevated"\n');
      assert.match(headlessBin(codex).error, /isn't set up/, "a key after [[windows.extra]]");
      codexConfig('[windows]\nsandbox = "unelevated"\n[[profiles]]\nsandbox = "nope"\n');
      assert.equal(headlessBin(codex).error, undefined, "[windows]'s own, not the array's after it");
      // what prepare() passes is what it reads then, not what check() read
      codexConfig('model = "x"\n');
      assert.throws(() => codex.prepare(run("c3"), { prompt: "p", answerId: "m5/e" }), /isn't set up/);
      codexConfig('[windows]\nsandbox = "elevated"\n');
    } else assert.equal(headlessBin(codex).error, undefined, "no sandbox setting needed off Windows");
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN = fake("claude", "--safe-mode --strict-mcp-config --json-schema --tools --allowedTools");
    assert.match(headlessBin(claude).error, /doesn't support --permission-prompts/);
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN = fake("claude-ok", "--safe-mode --strict-mcp-config --json-schema --permission-prompts --tools --allowedTools");
    assert.equal(headlessBin(claude).error, undefined);
    // the user's "keep no history" switched on: refused, said why; off (as
    // Claude Code reads a switch), it goes on
    for (const on of ["1", "true", "YES", "On"]) {
      process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = on;
      assert.match(headlessBin(claude).error, /Claude reviews need sessions they can resume, and CLAUDE_CODE_SKIP_PROMPT_HISTORY [\s\S]*unset it/, on);
    }
    for (const off of ["0", "false", "No", "off", ""]) {
      process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY = off;
      assert.equal(headlessBin(claude).error, undefined, JSON.stringify(off));
    }
    delete process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY;
    // a help printed in colour (forced): its flags are still found
    const coloured = path.resolve(import.meta.dirname, "fake-claude.mjs");
    process.env.CLICOLOR_FORCE = "1";
    assert.match(execFileSync(process.execPath, [coloured, "--help"], { encoding: "utf8" }), /\x1b\[[\d;]*m--safe-mode/, "the fake does print colours");
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN = coloured;
    assert.equal(headlessBin(claude).error, undefined, "flags found in a coloured help");
    delete process.env.CLICOLOR_FORCE;
    // the bridge's data folder inside a project: its runs would start in it
    const data = process.env.AGENT_REVIEW_BRIDGE_DIR;
    for (const marker of [".git", "AGENTS.md", ".mcp.json"]) {
      const proj = run(`proj-${marker}`);
      fs.writeFileSync(path.join(proj, marker), "");
      process.env.AGENT_REVIEW_BRIDGE_DIR = path.join(proj, "data");
      const inside = new RegExp(`start in .* inside a project \\(.*${marker.replace(".", "\\.")}\\)`);
      assert.match(headlessBin(claude).error, inside, marker);
      assert.match(headlessBin(codex).error, inside, marker);
    }
    // reached through a link into a project: the real folders count
    const inner = path.join(dir, "proj-.git", "inner");
    fs.mkdirSync(inner, { recursive: true });
    const link = path.join(dir, "link-to-inner");
    let linked = true;
    try {
      fs.symlinkSync(inner, link, IS_WIN ? "junction" : "dir");
    } catch {
      linked = false; // links not allowed here
    }
    if (linked) {
      process.env.AGENT_REVIEW_BRIDGE_DIR = path.join(link, "data");
      assert.match(headlessBin(claude).error, /inside a project \(.*proj-\.git.*\.git\)/, "through a link");
    }
    // a project file in the run folder itself
    process.env.AGENT_REVIEW_BRIDGE_DIR = data;
    fs.mkdirSync(RUN_CWD(), { recursive: true });
    fs.writeFileSync(path.join(RUN_CWD(), "AGENTS.md"), "");
    assert.match(headlessBin(claude).error, /inside a project \(.*AGENTS\.md\)/, "in the run folder itself");
    fs.rmSync(path.join(RUN_CWD(), "AGENTS.md"));
    // config folders alone above it (as the user's own in a home folder) make no project
    const home = run("home");
    for (const own of [".codex", ".claude", ".agents"]) fs.mkdirSync(path.join(home, own));
    process.env.AGENT_REVIEW_BRIDGE_DIR = path.join(home, "data");
    assert.equal(headlessBin(claude).error, undefined);
    // a data folder on a drive that isn't there: refused, said, not thrown
    const missingDrive = IS_WIN && "QRSTUVWXYZ".split("").find((l) => !fs.existsSync(`${l}:\\`));
    if (missingDrive) {
      process.env.AGENT_REVIEW_BRIDGE_DIR = `${missingDrive}:\\bridge`;
      assert.match(headlessBin(claude).error, /whether that is inside a project couldn't be checked/);
    }
    process.env.AGENT_REVIEW_BRIDGE_DIR = data;
    delete process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN;
    delete process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN;
    console.log("5 refused before a run: an unknown effort, a CLI lacking a needed flag, Codex on Windows without its sandbox, runs that would start inside a project");
  }

  // 6 the complete changes for a reviewer with no shell: a patch file per git
  // path, never cut (where the pasted diff is), named even when the pasted
  // diff is left out to fit; none written: nothing sent
  {
    const repo = run("repo");
    const g = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
    g("init", "-q");
    g("config", "user.email", "t@example.com");
    g("config", "user.name", "t");
    fs.writeFileSync(path.join(repo, "big.txt"), "old\n");
    g("add", ".");
    g("commit", "-qm", "base");
    g("config", "color.status", "always");
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
    fs.writeFileSync(path.join(repo, "big.txt"), lines.join("\n") + "\nTHE-LAST-LINE\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "brand new\n");
    const patches = path.join(dir, "patches", "p1");
    const req = reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo, includeDiff: true, patchDir: patches });
    assert.equal(req.error, undefined);
    const [file] = fs.readdirSync(patches).map((f) => path.join(patches, f));
    const patch = fs.readFileSync(file, "utf8");
    assert.ok(patch.includes("+THE-LAST-LINE") && !patch.includes("truncated"), "the whole patch");
    assert.match(patch, /git status --porcelain=v1 --untracked-files=all/);
    assert.match(patch, /^\?\? new\.txt$/m, "new files listed");
    assert.ok(req.text.includes(file), "the request names the file");
    assert.match(req.text, /diff truncated|The lists of new files are left out|```diff/, "the pasted diff is cut or left out here");
    // a request so long the pasted diff is left out: the patch file stays named
    const long = reviewRequest({ side: "claude", request: "R".repeat(25_000), plan: false, paths: [repo], folder: repo, includeDiff: true, patchDir: path.join(dir, "patches", "p2") });
    assert.ok(!long.text.includes("```diff"), "no pasted diff");
    assert.ok(long.text.includes(path.join(dir, "patches", "p2")), "the patch file is still named");
    // without a reviewer with no shell: no file
    reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo });
    assert.deepEqual(fs.readdirSync(path.join(dir, "patches")).sort(), ["p1", "p2"]);
    // can't be written: refused
    fs.writeFileSync(path.join(dir, "patches", "blocked"), "a file where its folder would go");
    const no = reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo, patchDir: path.join(dir, "patches", "blocked") });
    assert.match(no.error, /^Nothing was sent: the complete changes couldn't be written/);
    // a request refused for its size takes the patch files it wrote with it
    const huge = reviewRequest({ side: "claude", request: "R".repeat(REQUEST_ROOM + 1), plan: false, paths: [repo], folder: repo, includeDiff: true, patchDir: path.join(dir, "patches", "p4") });
    assert.ok(huge.error, "too big");
    assert.ok(!fs.existsSync(path.join(dir, "patches", "p4")), "its patch files go with it");
    // what can't be told isn't taken for "outside git" or sent without its
    // changes: git failing in a repository, a path that isn't there, one bad
    // path among good ones
    const ask = (paths, more = {}) => reviewRequest({ side: "claude", request: "Check.", plan: false, paths, folder: repo, patchDir: path.join(dir, "patches", "p3"), ...more });
    assert.match(withinBudget(Date.now() - 1, () => ask([repo])).error, /git couldn't read the repository/);
    assert.match(ask([path.join(dir, "no-such-folder")]).error, /isn't there/);
    assert.match(ask([repo, path.join(dir, "no-such-folder")]).error, /^Nothing was sent: [\s\S]*isn't there/);
    // a folder really outside git: sent, its files read directly
    const plainFolder = run("plain");
    fs.writeFileSync(path.join(plainFolder, "f.txt"), "x\n");
    const plainReq = ask([plainFolder]);
    assert.equal(plainReq.error, undefined);
    assert.match(plainReq.text, /not in a git repository/);
    // and without a reviewer with no shell, git failing stays what it was
    assert.equal(withinBudget(Date.now() - 1, () => reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo })).error, undefined);
    console.log("6 a reviewer with no shell: the whole patch in a file the request names, even when the pasted diff is cut or left out; none written, git failing or a missing path: nothing sent");

    // 7 a reviewer whose sandbox refuses git on Windows: the file when it can
    // be written, the request without it when it can't
    const need = (apps, win) => patchNeed(apps, win);
    assert.deepEqual([need(["gemini"], true), need(["openai"], true), need(["codex"], true), need(["gemini"], false), need(["openai", "claude-code"], false), need(["join"], true)], ["try", "try", null, null, "must", "try"]);
    const optional = (name, more = {}) => reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo, patchDir: path.join(dir, "patches", name), patchOptional: true, ...more });
    assert.ok(optional("p5").text.includes(path.join(dir, "patches", "p5")), "named");
    fs.writeFileSync(path.join(dir, "patches", "blocked"), "a file where its folder would go");
    const without = optional("blocked");
    assert.equal(without.error, undefined);
    assert.ok(!without.text.includes(path.join(dir, "patches", "blocked")) && without.text.includes("git"), "sent with the command alone");
    assert.equal(withinBudget(Date.now() - 1, () => optional("p6")).error, undefined, "git failing: sent as before");
    // a request that only fits without the file's name goes without it; one
    // whose reviewer has nothing else is refused
    const spare = REQUEST_ROOM - reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo }).text.length;
    const full = { request: "R".repeat(spare - 100) };
    const tight = optional("p8", full);
    assert.ok(tight.text && !tight.text.includes(".patch"), tight.error);
    assert.ok(optional("p9", { ...full, patchOptional: false }).error);
    // every turn: the turn's own changes too
    const base = baseline(repo);
    fs.writeFileSync(path.join(repo, "big.txt"), "THIS-TURN\n");
    const job = { chat: "a chat", prompt: "Go.", lastMessage: "Done.", cwd: repo, base, snap: baseline(repo), tracked: {}, patchDir: path.join(dir, "patches", "p7") };
    const turnOf = (j) => JSON.parse(execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../src/turnjob.mjs")], { input: JSON.stringify(j), encoding: "utf8" }));
    const turnFile = path.join(job.patchDir, "turn-1.patch");
    assert.ok(turnOf(job).text.includes(turnFile), "the turn's patch named");
    assert.match(fs.readFileSync(turnFile, "utf8"), /^\+THIS-TURN$/m);
    assert.equal(fs.readdirSync(job.patchDir).length, 2, "and the tracked path's");
    let made = 0;
    turnRequest({ ...job, summary: "big.txt | 1 +", command: () => `git ${++made}`, folder: repo });
    assert.equal(made, REVIEW_SHELLS.length, "its command made once per shell, not per layout");
    assert.ok(!turnOf({ ...job, patchDir: undefined }).text.includes(".patch"), "none unless asked for");
    console.log("7 a reviewer kept from git on Windows: the patch files as an extra, for every turn too");
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
