// Stands in for `codex exec --json` in tests, as the Codex CLI (0.167, 0.174)
// behaved when it was measured: the prompt on stdin, JSON lines out (the
// thread id first, the answer as the last agent message), threads resumed by
// id (`exec resume <id> -`). Before its answer it reports an error it
// recovers from, as a reconnect does. It answers with the decision in
// <data dir>/fake-codex.json ({ decision }, default approved); each start is
// a line in fake-codex.log.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("--ignore-user-config --ignore-rules --skip-git-repo-check --output-schema --disable --json");
  process.exit(0);
}
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
let asked = {};
try {
  asked = JSON.parse(fs.readFileSync(path.join(dir, "fake-codex.json"), "utf8"));
} catch {
  // the default
}
const prompt = fs.readFileSync(0, "utf8");
const id = JSON.parse(fs.readFileSync(opt("--output-schema"), "utf8")).properties.request_id.enum[0];
const resumed = args[1] === "resume" ? args.at(-2) : null;
const thread = resumed ?? crypto.randomUUID();
const gitConfig = Object.fromEntries(["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"].map((k) => [k, process.env[k] ?? null]));
fs.appendFileSync(path.join(dir, "fake-codex.log"), JSON.stringify({ at: Date.now(), args, resumed, thread, id, prompt, gitConfig, cwd: process.cwd() }) + "\n");
const decision = asked.decision ?? "approved";
const answer = { request_id: id, decision, note: "FAKE-CODEX note.", blocking: decision === "approved" ? [] : [{ title: "FAKE-CODEX-BLOCKER", detail: null, file: null, line: null }], should_fix: [], nits: [] };
const line = (e) => process.stdout.write(JSON.stringify(e) + "\n");
line({ type: "thread.started", thread_id: thread });
line({ type: "turn.started" });
line({ type: "error", message: "Reconnecting... 1/5" });
line({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(answer) } });
line({ type: "turn.completed", usage: {} });
