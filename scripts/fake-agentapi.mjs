// Stands in for the Antigravity App's `agentapi` in tests: a message goes into
// the chat's transcript as the App wrote it when it was measured (2.38.0), a
// chat that isn't there is refused with the App's own words. Each call is a
// line in <data dir>/agentapi.log; a transcript that doesn't exist is a chat
// that doesn't exist. <data dir>/agentapi.json: { mode } "down", "hang", or
// "slow" (takes a while before the message is in).

import fs from "node:fs";
import path from "node:path";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const [cmd, ...rest] = process.argv.slice(2);
const [id, text] = rest.filter((a) => a !== "--as-user");
fs.appendFileSync(path.join(dir, "agentapi.log"), JSON.stringify({ cmd, asUser: rest.includes("--as-user"), id, text }) + "\n");
let mode = null;
try {
  mode = JSON.parse(fs.readFileSync(path.join(dir, "agentapi.json"), "utf8")).mode;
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
if (!fs.existsSync(file)) refuse(`failed to send message to conversation ${id}: rpc error: code = NotFound desc = not_found: trajectory not found: ${id}: not found (error ID: abc)`);
fs.appendFileSync(file, JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n` }) + "\n");
if (mode === "hang") await new Promise((r) => setTimeout(r, 60_000));
console.log(JSON.stringify({ response: { sendMessage: { recipientId: id, content: text } } }));
