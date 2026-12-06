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
const { HEADLESS, runEnv, headlessBin, RUN_CWD } = await import("../src/headless.mjs");
const { reviewRequest } = await import("../src/request.mjs");
const { withinBudget } = await import("../src/git.mjs");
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
  // 1 the environment of one run: names dropped (a trailing _ drops a whole
  // prefix), others added, the bridge's own left as it is
  {
    const base = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CONFIG_DIR: "c", PATH: "p" };
    assert.deepEqual(runEnv({ drop: ["CLAUDECODE", "CLAUDE_CODE_"], set: { A: "1" } }, base), { CLAUDE_CONFIG_DIR: "c", PATH: "p", A: "1" });
    assert.deepEqual(runEnv(undefined, base), base);
    assert.equal(base.CLAUDECODE, "1", "the bridge's own environment isn't changed");
    console.log("1 a run's environment: dropped and added names, the bridge's own untouched");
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
    console.log("3 Codex's output: thread id, last message as the answer, only for this request, failures said");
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
    process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN = fake("codex", full);
    if (IS_WIN) {
      assert.equal(headlessBin(codex).error, undefined, "a known sandbox value");
      codexConfig("[windows]\nsandbox = 'unelevated'\n");
      assert.equal(headlessBin(codex).error, undefined);
      codexConfig('[windows]\nsandbox = "something"\n');
      assert.match(headlessBin(codex).error, /set to "something"[\s\S]*doesn't know/);
      codexConfig('model = "x"\n');
      assert.match(headlessBin(codex).error, /isn't set up/);
      codexConfig('[windows]\nsandbox = "elevated"\n');
    } else assert.equal(headlessBin(codex).error, undefined, "no sandbox setting needed off Windows");
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN = fake("claude", "--safe-mode --strict-mcp-config --json-schema --tools --allowedTools");
    assert.match(headlessBin(claude).error, /doesn't support --permission-prompts/);
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN = fake("claude-ok", "--safe-mode --strict-mcp-config --json-schema --permission-prompts --tools --allowedTools");
    assert.equal(headlessBin(claude).error, undefined);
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
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
    fs.writeFileSync(path.join(repo, "big.txt"), lines.join("\n") + "\nTHE-LAST-LINE\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "brand new\n");
    const patches = path.join(dir, "patches", "p1");
    const req = reviewRequest({ side: "claude", request: "Check.", plan: false, paths: [repo], folder: repo, includeDiff: true, patchDir: patches });
    assert.equal(req.error, undefined);
    const [file] = fs.readdirSync(patches).map((f) => path.join(patches, f));
    const patch = fs.readFileSync(file, "utf8");
    assert.ok(patch.includes("+THE-LAST-LINE") && !patch.includes("truncated"), "the whole patch");
    assert.match(patch, /\?\? new\.txt/, "new files listed");
    assert.ok(req.text.includes(file), "the request names the file");
    assert.match(req.text, /diff truncated|The file lists are left out|```diff/, "the pasted diff is cut or left out here");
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
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
