// Preload only in the isolated test server. Keep real broker, hooks and lock.
import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const file = (...parts) => path.join(dir, ...parts);
assert.ok(path.basename(dir).startsWith("agent-review-bridge-desktop-"));
const log = (event) => fs.appendFileSync(file("events"), event + "\n");
const write = (name, value) => fs.writeFileSync(name, JSON.stringify(value));
const record = file("claude", "sessions", process.pid + ".json");
const sync = child.execFileSync;
child.execFileSync = (bin, args, opts) => {
  if (bin === "/usr/bin/xcode-select") return dir;
  if (!["open", "cmd.exe"].includes(bin) || !String(args.at(-1)).startsWith("claude:")) return sync(bin, args, opts);
  const url = new URL(args.at(-1));
  if (url.hostname === "resume") {
    if (fs.existsSync(file("fail-open"))) throw new Error("open failed (test)");
    const sessionId = url.searchParams.get("session");
    const hostSessionId = "local_" + crypto.randomUUID();
    write(file("desktop", "account", "org", hostSessionId + ".json"), { sessionId: hostSessionId, cliSessionId: sessionId });
    write(file("shown"), { sessionId, hostSessionId });
    // a spare until its first turn, with no status yet, as Desktop keeps it;
    // none at all while it runs as many as it wants to
    if (!fs.existsSync(file("at-cap"))) write(record, { pid: process.pid, entrypoint: "claude-desktop", sessionId, hostSessionId, spare: true });
    fs.rmSync(file("closed"), { force: true });
  }
};
// The n-th text read of a pending-claude- reservation fails once (EBUSY), n
// being what the file "busy-pending" holds (tracking the data folder reads
// them too, as bytes)
const readFile = fs.readFileSync;
let pendingReads = 0;
fs.readFileSync = (name, ...rest) => {
  if (rest[0] === "utf8" && String(name).includes("pending-claude-") && fs.existsSync(file("busy-pending")) && ++pendingReads === Number(readFile(file("busy-pending"), "utf8"))) {
    fs.rmSync(file("busy-pending"));
    pendingReads = 0;
    throw Object.assign(new Error("busy (test)"), { code: "EBUSY" });
  }
  return readFile(name, ...rest);
};
const run = promisify(child.execFile);
child.execFile = child.execFile.bind(child);
child.execFile[promisify.custom] = async (bin, args, opts) => {
  if (bin === "fixture-claude") {
    log("seed");
    assert.ok(args.includes("--safe-mode"));
    assert.equal(args.at(-2), "--", "--tools must not take the prompt as a tool");
    if (fs.existsSync(file("timeout"))) throw Object.assign(new Error("timeout"), { killed: true });
    if (fs.existsSync(file("fail-seed-match"))) {
      const target = fs.readFileSync(file("fail-seed-match"), "utf8").trim();
      if (target && args.includes(target)) throw Object.assign(new Error("seed failed for " + target), { code: 1, stderr: "seed failed for " + target });
    }
    assert.equal(opts.env.CLAUDE_CODE_MESSAGING_TOKEN, undefined);
    assert.equal(opts.env.CLAUDE_CODE_CHILD_SESSION, undefined);
    assert.equal(opts.env.CLAUDE_PROJECT_DIR, undefined);
    const session_id = args[args.indexOf("--session-id") + 1];
    return { stdout: "warning\n" + JSON.stringify({ type: "result", session_id }) };
  }
  const helper = args.findIndex((a) => /claude-wake\.(swift|ps1)$/.test(a));
  if (helper < 0) return run(bin, args, opts);
  const [action, prompt, mode] = args.slice(helper + 1);
  if (action === "--check") return { stdout: fs.existsSync(file("closed")) ? "closed" : "running" };
  if (action === "--check-idle") {
    if (fs.existsSync(file("typing"))) {
      log("deferred");
      throw Object.assign(new Error("typing"), { code: 75 });
    }
    return { stdout: "running" };
  }
  const { sessionId, hostSessionId } = JSON.parse(fs.readFileSync(file("shown")));
  assert.equal(action, hostSessionId);
  assert.match(prompt, /^Agent review bridge connection check /);
  if (fs.existsSync(file("reject-draft"))) {
    log("draft-" + mode);
    throw new Error("draft present");
  }
  write(record, { pid: process.pid, entrypoint: "claude-desktop", sessionId, hostSessionId, status: "idle" });
  write(file("listeners", "claude-" + sessionId + ".json"), { pid: process.pid, beat: Date.now(), hostId: action });
  log(mode);
  return { stdout: "" };
};
syncBuiltinESMExports();
