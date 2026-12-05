// Stands in for the Antigravity App's `agentapi` in tests: a message goes into
// the chat's transcript as the App wrote it when it was measured (2.38.0), a
// chat that isn't there is refused with the App's own words. Each call is a
// line in <data dir>/agentapi.log; a transcript that doesn't exist is a chat
// that doesn't exist. <data dir>/agentapi.json: { mode } "down", "hang", or
// "slow" (takes a while before the message is in). new-conversation makes a
// chat, whose first turn ends as the App's would, with the Stop hook; with
// { seed } "fails", "never" (no hook), or "other" (another model was used).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const [cmd, ...rest] = process.argv.slice(2);
const opt = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const plain = rest.filter((a) => !a.startsWith("--"));
const [id, text] = cmd === "new-conversation" ? [crypto.randomUUID(), plain[0]] : plain;
fs.appendFileSync(path.join(dir, "agentapi.log"), JSON.stringify({ cmd, asUser: rest.includes("--as-user"), id, text, model: opt("model"), title: opt("title") }) + "\n");
let mode = null;
let seed = null;
try {
  ({ mode, seed } = JSON.parse(fs.readFileSync(path.join(dir, "agentapi.json"), "utf8")));
} catch {
  // as usual
}
const refuse = (error) => {
  console.log(JSON.stringify({ response: {}, error }));
  process.exit(1);
};
if (mode === "slow") await new Promise((r) => setTimeout(r, 1500));
if (mode === "down") refuse("rpc error: code = Unavailable desc = connection refused");
const file = path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
const step = (e) => fs.appendFileSync(file, JSON.stringify({ source: "", status: "DONE", ...e }) + "\n");
if (cmd === "new-conversation") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  step({ type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  step({ type: "PLANNER_RESPONSE", content: "ready" });
  const input = { hookEventName: "Stop", conversationId: id, transcriptPath: file, lastUserInput: text, fullyIdle: true, modelName: seed === "other" ? "gemini-4-hydrogen-tiered-high" : (opt("model") ?? "gemini-4-hydrogen-tiered-high"), ...(seed === "fails" ? { terminationReason: "ERROR", error: "RESOURCE_EXHAUSTED" } : { terminationReason: "NO_TOOL_CALL", error: "" }) };
  if (seed !== "never") spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/hook.mjs"), "--app", "antigravity", "--event", "stop"], { input: JSON.stringify(input) });
  console.log(JSON.stringify({ response: { newConversation: { prompt: text, conversationId: id } } }));
  process.exit(0);
}
if (!fs.existsSync(file)) refuse(`failed to send message to conversation ${id}: rpc error: code = NotFound desc = not_found: trajectory not found: ${id}: not found (error ID: abc)`);
fs.appendFileSync(file, JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n` }) + "\n");
if (mode === "hang") await new Promise((r) => setTimeout(r, 60_000));
console.log(JSON.stringify({ response: { sendMessage: { recipientId: id, content: text } } }));
