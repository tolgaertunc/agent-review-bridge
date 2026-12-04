// The Antigravity App's side of the bridge, for Gemini chats there: which of
// the bridge's messages a chat has been given, read from the chat's own
// transcript, and the names its plugin goes by (see scripts/install.mjs).
// src/sidecar.mjs hands the messages over, src/hook.mjs reports turns.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN = "agent-review-bridge";
// Antigravity names a plugin's MCP server <plugin>_<server>
export const MCP_SERVER = "bridge";
export const MCP_NAME = `${PLUGIN}_${MCP_SERVER}`;
// its sidecar, as config.json there names it
export const SIDECAR = `${PLUGIN}/wake`;
// a chat's id, as the app's own "copy id" gives it
export const CHAT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// the app gives a sidecar its data folder; the same one by default
export const transcriptOf = (id) =>
  path.join(process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity"), "brain", id, ".system_generated", "logs", "transcript_full.jsonl");

// One message, for good: ids start over with a new state.json, while the chat,
// the claims and the outbox may still have an old one
export const messageKey = (m) => `${m.id}-${m.ts}`;
// what the sidecar ends each message with, so the chat's transcript shows it
export const mark = (m) => `(bridge message ${messageKey(m)})`;
const MARK = /\(bridge message (m\d+-\d+)\)/g;

// The bridge's messages in a chat, oldest first: { key, answered }, `answered`
// once the model has said anything after it. Only their marks are read.
export function bridgeMessages(file) {
  let lines;
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return []; // no transcript (yet)
  }
  const out = [];
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // empty, or being written
    }
    if (e?.type === "PLANNER_RESPONSE") for (const m of out) m.answered = true;
    // (the last one: the message itself may quote another's)
    const key = e?.type === "USER_INPUT" && typeof e.content === "string" ? [...e.content.matchAll(MARK)].at(-1)?.[1] : null;
    if (key) out.push({ key, answered: false });
  }
  return out;
}
