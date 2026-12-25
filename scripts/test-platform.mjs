// Where the bridge finds the apps' bundled CLIs, and how it reads Claude
// Desktop's session records, against fake app layouts in a throwaway dir (the
// real apps, if installed, are never used).

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { codexInMacApps, surfaceFrom, desktopHostState, desktopHostOf, commandOf, agentapiCommand, hookOwner, hasPrintFlag, runnable, foundAbove, processInfo } from "../src/platform.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-platform-"));
const touch = (...parts) => {
  const f = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "");
  return f;
};
const resources = (dir, app) => path.join(dir, app, "Contents", "Resources");

try {
  // 1 macOS ChatGPT.app: current layout (codex-cli + manifest) beats the old one
  {
    const r = resources("apps1", "ChatGPT.app");
    touch(r, "codex");
    const current = touch(r, "codex-cli", "bin", "codex");
    touch(r, "codex-cli", "codex-package.json");
    fs.writeFileSync(path.join(root, r, "codex-cli", "codex-package.json"), JSON.stringify({ entrypoint: "bin/codex" }));
    assert.equal(codexInMacApps([path.join(root, "apps1")]), current);
    console.log("platform 1 macOS current layout: codex-cli/bin/codex");
  }

  // 2 the manifest's entrypoint is followed; without one, bin/codex
  {
    const r = resources("apps2", "ChatGPT.app");
    const moved = touch(r, "codex-cli", "libexec", "codex");
    fs.writeFileSync(path.join(root, r, "codex-cli", "codex-package.json"), JSON.stringify({ entrypoint: "libexec/codex" }));
    assert.equal(codexInMacApps([path.join(root, "apps2")]), moved);
    const r3 = resources("apps3", "ChatGPT.app");
    const plain = touch(r3, "codex-cli", "bin", "codex");
    assert.equal(codexInMacApps([path.join(root, "apps3")]), plain);
    console.log("platform 2 macOS manifest entrypoint followed, bin/codex without one");
  }

  // 3 older builds (Resources/codex); ChatGPT.app wins over Codex.app; nothing
  {
    const old = touch(resources("apps4", "Codex.app"), "codex");
    assert.equal(codexInMacApps([path.join(root, "apps4")]), old);
    const chatgpt = touch(resources("apps4", "ChatGPT.app"), "codex");
    assert.equal(codexInMacApps([path.join(root, "apps4")]), chatgpt);
    assert.equal(codexInMacApps([path.join(root, "none")]), null);
    console.log("platform 3 macOS old layout, ChatGPT.app first, none found");
  }

  // 4 source labels and Claude Desktop's bundled Claude Code, in a child with a
  // fake home and an empty PATH (platform.mjs reads them at import)
  {
    const home = path.join(root, "home");
    // Windows env names are case-insensitive (Path vs PATH): drop them all first
    const drop = /^(path|home|userprofile|appdata|localappdata|agent_review_bridge_codex_bin|agent_review_bridge_claude_bin|claude_code_execpath)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.test(k)));
    // (no Store package either: this machine's own would be found)
    Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), PATH: "", AGENT_REVIEW_BRIDGE_FAKE_STORE: "" });
    const versionDir = process.platform === "win32" ? path.join(env.APPDATA, "Claude", "claude-code", "2.1.0", "abc") : path.join(home, "Library", "Application Support", "Claude", "claude-code", "2.1.0", "abc");
    const claude = process.platform === "win32" ? path.join(versionDir, "claude.exe") : path.join(versionDir, "claude.app", "Contents", "MacOS", "claude");
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    fs.writeFileSync(claude, "");
    const probe = (extra) => {
      // a file URL: import() doesn't take a Windows drive path
      const url = JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../src/platform.mjs")).href);
      const code = `import(${url}).then((m) => console.log(JSON.stringify({ codex: m.locateCodexCli(), claude: m.findClaudeCli(), desktop: m.chatgptDesktopInstalled() })))`;
      const r = spawnSync(process.execPath, ["-e", code], { env: { ...env, ...extra }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    assert.deepEqual(probe({ AGENT_REVIEW_BRIDGE_CODEX_BIN: "/x/codex" }).codex, { path: "/x/codex", source: "override" });
    // no ChatGPT Desktop, npm's codex on PATH: on Windows its .cmd shim can't
    // be started without a shell, so the package's own script is used, and
    // none at all without it
    if (process.platform === "win32") {
      const npm = path.join(root, "npm");
      touch("npm", "codex.cmd");
      const desktopless = { PATH: npm, LOCALAPPDATA: path.join(home, "AppData", "Local") };
      assert.equal(probe(desktopless).codex, null, "a shim without its package");
      const js = touch("npm", "node_modules", "@openai", "codex", "bin", "codex.js");
      assert.deepEqual(probe(desktopless).codex, { path: js, source: "path" });
      // ChatGPT Desktop installed: only its own codex where the app puts it
      // says so, whichever codex the bridge is told to run
      assert.equal(probe(desktopless).desktop, false, "the Codex CLI alone: no ChatGPT Desktop");
      assert.equal(probe({ ...desktopless, AGENT_REVIEW_BRIDGE_CODEX_BIN: js }).desktop, false, "a standalone codex named: still none");
      assert.equal(probe({ ...desktopless, AGENT_REVIEW_BRIDGE_CODEX_BIN: path.join(root, "gone", "codex.exe") }).desktop, false, "a named codex that's gone: none");
      touch("home", "AppData", "Local", "OpenAI", "Codex", "bin", "1.0", "codex.exe");
      assert.equal(probe({ ...desktopless, AGENT_REVIEW_BRIDGE_CODEX_BIN: js }).desktop, true, "the app's own codex there: installed, whatever is named");
      // the Store package's codex before one left from an install before it
      const store = touch("store", "app", "resources", "codex.exe");
      assert.deepEqual(probe({ ...desktopless, AGENT_REVIEW_BRIDGE_FAKE_STORE: path.join(root, "store") }).codex, { path: store, source: "app" }, "the Store package's codex first");
      fs.rmSync(path.join(home, "AppData", "Local", "OpenAI"), { recursive: true });
      assert.equal(probe({ ...desktopless, AGENT_REVIEW_BRIDGE_FAKE_STORE: path.join(root, "store") }).desktop, true, "the Store package alone: installed");
      // another package manager's shim earlier on PATH doesn't hide npm's
      touch("pnpm", "codex.cmd");
      assert.deepEqual(probe({ ...desktopless, PATH: [path.join(root, "pnpm"), npm].join(path.delimiter) }).codex, { path: js, source: "path" }, "a shim that can't be started is skipped");
      assert.equal(commandOf(String.raw`C:\x\codex.JS`, ["a"])[0], process.execPath, "a script's extension in capitals is still a script");
      console.log("platform 4b no ChatGPT Desktop: npm's codex script, not its .cmd shim, nor another manager's shim before it; the Store package's codex first");
    }
    // 4c a codex earlier on PATH that can't be started (a folder; outside
    // Windows, a file without the exec permission) doesn't hide a later one
    {
      const [bad, good] = [path.join(root, "bad"), path.join(root, "good")];
      let want;
      if (process.platform === "win32") {
        fs.mkdirSync(path.join(bad, "codex.exe"), { recursive: true });
        want = touch("good", "codex.exe");
      } else {
        fs.chmodSync(touch("bad", "codex"), 0o644);
        want = touch("good", "codex");
        fs.chmodSync(want, 0o755);
      }
      const r = probe({ PATH: [bad, good].join(path.delimiter), LOCALAPPDATA: path.join(home, "AppData", "Local") });
      // (a real ChatGPT.app on this Mac would be found first)
      if (!r.desktop) assert.deepEqual(r.codex, { path: want, source: "path" }, "the first one on PATH that can be started");
      assert.equal(runnable(bad), false, "a folder isn't a command");
      assert.equal(runnable(path.join(bad, "codex.exe")), false);
      // a script needs no exec permission (node starts it); outside Windows a
      // native file does
      const script = touch("noexec", "codex.js");
      const native = touch("noexec", "codex");
      if (process.platform !== "win32") for (const f of [script, native]) fs.chmodSync(f, 0o644);
      assert.equal(runnable(script, false), true, "a script without the exec permission");
      assert.equal(runnable(native, true), true, "Windows: no exec permission to look at");
      // (on macOS and Linux only: a Windows file can't lose the exec permission)
      if (process.platform !== "win32") assert.equal(runnable(native, false), false, "a native file without the exec permission");
      console.log("platform 4c an entry on PATH that can't be started is skipped; a script needs no exec permission");
    }
    if (process.platform === "win32" || process.platform === "darwin") {
      assert.equal(probe({}).claude, claude);
      // Claude Desktop's newer Windows folder: before the old one
      if (process.platform === "win32") {
        const moved = touch("moved", "Claude-Data", "some.package_1", "claude-code", "2.2.0", "abc", "claude.exe");
        assert.equal(probe({ LOCALAPPDATA: path.join(root, "moved") }).claude, moved);
      }
      console.log("platform 4 override labelled; Claude Desktop's bundled Claude Code found");
    } else console.log("platform 4 override labelled (no bundled Claude Code on this OS)");
    // the standalone install's ~/.local/bin, off PATH: before Desktop's copy
    const standalone = path.join(home, ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
    fs.mkdirSync(path.dirname(standalone), { recursive: true });
    fs.writeFileSync(standalone, "");
    assert.equal(probe({}).claude, standalone, "~/.local/bin's claude");
    // on Windows, npm's claude.cmd as its package's script (a shim without it is skipped)
    if (process.platform === "win32") {
      touch("npm-claude", "claude.cmd");
      const PATH = path.join(root, "npm-claude");
      assert.equal(probe({ PATH }).claude, standalone, "a shim without its package");
      // its package's script before 2.1 (cli.js), its native claude.exe now (first)
      const js = touch("npm-claude", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      assert.equal(probe({ PATH }).claude, js);
      const native = touch("npm-claude", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
      assert.equal(probe({ PATH }).claude, native);
    }
    fs.rmSync(standalone);
    console.log("platform 4c Claude Code: ~/.local/bin off PATH, before Desktop's copy; npm's script, not its shim");
  }

  // 4d the Antigravity App's agentapi: on Windows the program its .bat runs,
  // never the .bat (cmd.exe cuts a message at its first line end)
  {
    const program = touch("antigravity app", "bin", "language_server.exe");
    const bat = touch("gemini", "agentapi.bat");
    fs.chmodSync(program, 0o755);
    fs.writeFileSync(bat, `@echo off\r\n"${program}" agentapi %*\r\n`);
    const text = 'two\nlines, %PATH% and "quotes"';
    process.env.AGENT_REVIEW_BRIDGE_AGENTAPI_BIN = bat;
    assert.deepEqual(agentapiCommand(["send-message", "id", text], true), [program, ["agentapi", "send-message", "id", text]]);
    fs.writeFileSync(bat, "@echo off\r\nrem something else\r\n");
    const [fallback, args] = agentapiCommand(["x"], true);
    assert.ok(fallback.endsWith(path.join("antigravity", "resources", "bin", "language_server.exe")), fallback);
    assert.deepEqual(args, ["agentapi", "x"]);
    delete process.env.AGENT_REVIEW_BRIDGE_AGENTAPI_BIN;
    assert.deepEqual(agentapiCommand(["x"], false), ["agentapi", ["x"]]);
    console.log("platform 4d agentapi: on Windows the App's own program, not its .bat");
  }

  // 5 where a server's chat runs, from the processes above it (command lines
  // as measured on Windows, and their macOS forms)
  {
    // (a process given as [executable, command line]: as processInfo gives both)
    const proc = (p) => (Array.isArray(p) ? { exe: p[0], command: p[1] } : { command: p });
    const s = (side, parent, grandparent) => surfaceFrom(side, proc(parent), proc(grandparent));
    const desktopApp = String.raw`"C:\Program Files\WindowsApps\OpenAI.Codex_26.1123_x64__x\app\ChatGPT.exe"`;
    for (const [side, parent, grandparent, want] of [
      ["claude", String.raw`C:\Users\u\AppData\Roaming\Claude\claude-code\2.1.335\b4d8\claude.exe --output-format stream-json --verbose`, "", "app"],
      ["claude", String.raw`C:\Users\u\AppData\Local\Claude-Data\anthropicpbc.claude_fnn82j28hfe8t\claude-code\2.1.340\b4d8\claude.exe --verbose`, "", "app"],
      // (macOS: ps leaves the path's space unquoted; its comm is argv[0], here
      // the whole path, but a bare name when started from PATH: too weak)
      ["claude", ["/Users/u/Library/Application Support/Claude/claude-code/2.1.309/claude.app/Contents/MacOS/claude", "/Users/u/Library/Application Support/Claude/claude-code/2.1.309/claude.app/Contents/MacOS/claude --output-format stream-json"], "", "app"],
      ["claude", ["claude", "claude --no-chrome"], "", "unknown"],
      ["claude", "claude --no-chrome", "", "unknown"],
      ["claude", [String.raw`C:\Users\u\.local\bin\claude.exe`, "claude --no-chrome"], "", "cli"],
      ["claude", ["/usr/bin/node", "node /x/claude --model claude"], "", "unknown"],
      ["claude", String.raw`"C:\Users\u\.local\bin\claude.exe" --no-chrome --resume x`, "", "cli"],
      ["claude", "/Users/u/.local/bin/claude", "", "cli"],
      ["claude", String.raw`"C:\Program Files\Claude CLI\claude.exe" --resume x`, "", "cli"],
      ["claude", "node something.js", "", "unknown"],
      // "claude" only among the arguments, or in a folder's name: not the program
      ["claude", "node wrapper.js --model claude --x", "", "unknown"],
      ["claude", String.raw`C:\tools\run.exe claude`, "", "unknown"],
      ["claude", "/Users/u/claude/bin/agent --x", "", "unknown"],
      ["claude", String.raw`C:\tools\run.exe C:\Users\u\AppData\Roaming\Claude\claude-code\2.1.335\b4d8\claude.exe`, "", "unknown"],
      ["claude", "", "", "unknown"],
      ["openai", String.raw`"\\?\C:\Users\u\.codex\packages\app-server-daemon\releases\0.174.0\bin\codex.exe" app-server --listen unix:// --analytics-default-enabled --managed-daemon`, "", "cli"],
      ["openai", String.raw`"C:\Program Files\WindowsApps\OpenAI.Codex_26.1123_x64__x\app\resources\codex.exe" -c features.x=true app-server --analytics-default-enabled`, desktopApp, "app"],
      ["openai", "/Applications/ChatGPT.app/Contents/Resources/codex app-server", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", "app"],
      ["openai", "/Applications/ChatGPT.app/Contents/Resources/codex app-server", ["/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"], "app"],
      ["openai", "codex app-server", "explorer.exe", "unknown"],
      // the app's name only among the grandparent's arguments: not its program
      ["openai", "codex app-server", String.raw`cmd.exe /c C:\Program Files\WindowsApps\OpenAI.Codex_26.1123_x64__x\app\resources\codex.exe app-server`, "unknown"],
      ["openai", "codex app-server", [String.raw`C:\Windows\System32\cmd.exe`, String.raw`cmd.exe /c "C:\Program Files\WindowsApps\OpenAI.Codex_26.1123_x64__x\app\ChatGPT.exe" x`], "unknown"],
      ["openai", "codex app-server", ["ChatGPT", "ChatGPT"], "unknown"],
      ["openai", "codex exec", desktopApp, "unknown"],
      ["antigravity", "x", "y", "unknown"],
    ])
      assert.equal(s(side, parent, grandparent), want, `${side}: ${parent}`);
    console.log("platform 5 a server's surface: Desktop's own claude or app-server is the app, the CLI's is the CLI, anything else unknown");
  }

  // 5a what a Claude hook's listener lives with: on Windows the claude above
  // its Git Bash; anything else above it isn't looked past
  {
    const above = (...programs) => async () => programs.map((exe, i) => ({ exe, ppid: 101 + i }));
    const bash = String.raw`C:\Program Files\Git\bin\bash.exe`;
    const claude = String.raw`C:\Users\u\.local\bin\claude.exe`;
    assert.equal(await hookOwner(100, above(bash, bash, claude)), 102);
    assert.equal(await hookOwner(100, above(claude)), 100);
    assert.equal(await hookOwner(100, above(bash)), 101, "that claude has already ended");
    assert.equal(await hookOwner(100, above(String.raw`C:\node.exe`, bash, claude)), 100);
    assert.equal(await hookOwner(100, null), 100, "elsewhere: its parent");
    for (const [command, want] of [
      ["claude -p --model haiku say ok", true],
      ["claude --resume abc --print", true],
      [String.raw`"C:\Users\u\.local\bin\claude.exe" "--print" --resume abc`, true],
      [String.raw`"C:\Users\u\.local\bin\claude.exe" -p "say \"ok\""`, true],
      ['claude.exe --add-dir "C:\\work files\\\\" -p "hello world"', true],
      [String.raw`C:\x\claude.exe "explain git add -p please"`, false],
      [String.raw`C:\x\claude.exe "explain \"git add\" -p please"`, false],
      ["claude --permission-mode plan --output-format stream-json", false],
    ])
      assert.equal(hasPrintFlag(command), want, command);
    console.log("platform 5a a Claude hook's owner on Windows: the claude above its shell");
  }

  // 5b Claude Desktop's record of a session, as read while Desktop writes it:
  // none yet, then partial (no session named), then complete
  {
    process.env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR = path.join(root, "desktop-sessions");
    const file = touch("desktop-sessions", "account", "org", "local_s-1.json");
    const write = (text) => fs.writeFileSync(file, text);
    write("");
    assert.equal(desktopHostState("s", "local_s-1"), "none", "empty file: no record yet");
    write(`{"sessionId":"local_s-1","cli`);
    assert.equal(desktopHostState("s", "local_s-1"), "none", "cut short: no record yet");
    write(JSON.stringify({ sessionId: "local_s-1" }));
    assert.equal(desktopHostState("s", "local_s-1"), "unclear", "names no session yet");
    write(JSON.stringify({ sessionId: "local_s-1", cliSessionId: "s" }));
    assert.equal(desktopHostState("s", "local_s-1"), "match", "complete");
    assert.equal(desktopHostOf("s", "local_s-1"), true);
    assert.equal(desktopHostOf("another", "local_s-1"), false);
    delete process.env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR;
    // its folder on Windows, as it is now and as it was
    if (process.platform === "win32") {
      const was = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };
      Object.assign(process.env, { LOCALAPPDATA: path.join(root, "local"), APPDATA: path.join(root, "roaming") });
      for (const [id, ...at] of [["new", "local", "Claude-Data", "some.package_1"], ["old", "roaming", "Claude"]])
        fs.writeFileSync(touch(...at, "claude-code-sessions", "account", "org", `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id }));
      assert.deepEqual(["new", "old"].map((id) => desktopHostState(id, `local_${id}`)), ["match", "match"]);
      Object.assign(process.env, was);
    }
    console.log("platform 5b Desktop session record: none, then partial, then match once complete");
  }

  // 6 a file found upward: from the nearest folder that exists, parts not
  // made yet holding nothing; through a link whose target is gone, where it
  // really is isn't known: it throws instead of looking above the link
  {
    const proj = path.join(root, "proj6");
    touch("proj6", "AGENTS.md");
    assert.equal(foundAbove(path.join(proj, "not", "made", "yet"), ["AGENTS.md"]), fs.realpathSync.native(path.join(proj, "AGENTS.md")));
    const target = path.join(root, "target6");
    fs.mkdirSync(target);
    const link = path.join(proj, "link");
    let linked = true;
    try {
      fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      linked = false; // links not allowed here
    }
    if (linked) {
      fs.rmSync(target, { recursive: true });
      assert.throws(() => foundAbove(path.join(link, "data", "runs"), ["AGENTS.md"]), /link whose target isn't there/);
      console.log("platform 6 found upward from the nearest folder there; a link whose target is gone throws");
    } else console.log("platform 6 found upward from the nearest folder there (links can't be made here: that part skipped)");
  }

  // 7 a process's start (see processInfo): the same each time it's looked up,
  // another for a process started later (ps's lstart: over a second later),
  // none for a process that's gone
  {
    await new Promise((r) => setTimeout(r, 1100));
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      const [a, b, mine] = await Promise.all([processInfo(child.pid), processInfo(child.pid), processInfo(process.pid)]);
      assert.ok(typeof a?.start === "string" && a.start, JSON.stringify(a));
      assert.equal(a.start, b.start);
      assert.ok(mine.start && mine.start !== a.start, `${mine.start} / ${a.start}`);
    } finally {
      child.kill();
    }
    assert.equal(await processInfo(spawnSync(process.execPath, ["-e", ""]).pid), null);
    console.log("platform 7 a process's start: the same each time, another for a later process, none once gone");
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
