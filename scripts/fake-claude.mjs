// Stands in for the Claude Code CLI's print mode in tests, as claude 2.1.337
// behaved when it was measured: the prompt on stdin, one JSON result with
// structured_output and session_id, sessions resumed by id. It answers with
// the decision in <data dir>/fake-claude.json ({ decision }, default
// approved); each start is a line in fake-claude.log, with the patch files
// its prompt names and whether they were there to read.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const args = process.argv.slice(2);
if (args.includes("--help")) {
  // in colour when it is forced, as a CLI's help can be
  const colour = process.env.CLICOLOR_FORCE === "1" ? (f) => `\x1b[1;36m${f}\x1b[0m` : (f) => f;
  console.log(["--safe-mode", "--strict-mcp-config", "--json-schema", "--permission-prompts", "--tools", "--allowedTools"].map(colour).join(" "));
  process.exit(0);
}
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
let asked = {};
try {
  asked = JSON.parse(fs.readFileSync(path.join(dir, "fake-claude.json"), "utf8"));
} catch {
  // the default
}
const prompt = fs.readFileSync(0, "utf8");
const id = JSON.parse(opt("--json-schema")).properties.request_id.enum[0];
const session = opt("--resume") ?? crypto.randomUUID();
const patches = [...prompt.matchAll(/then the patch\): (.+\.patch)/g)].map(([, p]) => ({ path: p, text: fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null }));
fs.appendFileSync(path.join(dir, "fake-claude.log"), JSON.stringify({ at: Date.now(), args, resumed: opt("--resume"), session, id, prompt, patches, sessionVar: process.env.CLAUDE_CODE_SESSION_ID ?? null, cwd: process.cwd() }) + "\n");
const decision = asked.decision ?? "approved";
const answer = { request_id: id, decision, note: "FAKE-CLAUDE note.", blocking: decision === "approved" ? [] : [{ title: "FAKE-CLAUDE-BLOCKER" }], should_fix: [], nits: [] };
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: session, structured_output: answer, result: "" }));
