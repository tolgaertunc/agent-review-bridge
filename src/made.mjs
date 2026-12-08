// The chats the bridge itself made, so the cleanup command can delete them
// and nothing else: one file per chat, <data dir>/made/<kind>/<id>.json, kept
// until the chat is deleted. Kinds: "codex" (a ChatGPT thread), "gemini-cli"
// (a conversation of the headless Gemini reviewer). A Gemini chat in the
// Antigravity App is marked in antigravity-made (src/appchats.mjs), which
// counts as its record here ("gemini-app").

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir } from "./platform.mjs";

export const KINDS = ["codex", "gemini-cli", "gemini-app"];
const dirOf = (kind) => path.join(dataDir(), kind === "gemini-app" ? "antigravity-made" : path.join("made", kind));
// ids are the apps' own (UUIDs); anything else is never used as a file name
const SAFE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/;

// (whole or not at all; never throws: a record that can't be written
// mustn't stop the chat being made)
export function remember(kind, id, info = {}) {
  if (!SAFE.test(id ?? "") || kind === "gemini-app") return;
  try {
    const dir = dirOf(kind);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `${id}.json`);
    if (fs.existsSync(f)) return;
    const tmp = `${f}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ id, ...info, at: Date.now() }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch {
    // the cleanup won't find it; the chat itself is fine
  }
}

// { id, name?, project?, at? } for every chat of a kind on record
export function madeOf(kind) {
  let names = [];
  try {
    names = fs.readdirSync(dirOf(kind));
  } catch {
    return [];
  }
  return names
    .filter((n) => (kind === "gemini-app" ? /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(n) : n.endsWith(".json")))
    .map((n) => {
      const id = kind === "gemini-app" ? n : n.slice(0, -5);
      try {
        return { ...JSON.parse(fs.readFileSync(path.join(dirOf(kind), n), "utf8")), id };
      } catch {
        return { id };
      }
    });
}

export const isRecorded = (kind, id) => SAFE.test(id ?? "") && fs.existsSync(path.join(dirOf(kind), kind === "gemini-app" ? id : `${id}.json`));

// once the chat is deleted (or found gone)
export function forget(kind, id) {
  if (!SAFE.test(id ?? "")) return;
  try {
    fs.rmSync(path.join(dirOf(kind), kind === "gemini-app" ? id : `${id}.json`), { force: true });
  } catch {
    // left on record; the next cleanup finds the chat gone
  }
}

// ------------------------------------------------------------ the user's word
// The cleanup runs only on the user's own command, and deletes only after the
// user answered the list. The prompt hook (Claude Code, Codex) notes each of
// the user's prompts here; a chat in the Antigravity App has no prompt hook,
// so its transcript is read instead.
export const CLEANUP_COMMAND = "agent-review-bridge-cleanup";
// the command itself, as the message begins (as typed, as a skill's mention,
// or as Claude Code passes a command on); naming it in a sentence isn't running it
const COMMAND = new RegExp(`^\\s*(<command-name>\\s*)?\\[?[/$]${CLEANUP_COMMAND}(?![\\w-])`);
export const isCleanupCommand = (text) => COMMAND.test(String(text ?? ""));
const stampOf = (e) => path.join(dataDir(), "prompts", `${e.app}-${String(e.id).replace(/[^0-9A-Za-z._-]/g, "_")}.json`);

export function stampPrompt(endpoint, text) {
  try {
    const f = stampOf(endpoint);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), cleanup: isCleanupCommand(text) }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch {
    // the cleanup will ask the user to run its command again
  }
}

// The user's latest prompt in this chat: { at, cleanup } (at: a time, or for
// the App the entry's place in the transcript), or null. `transcript` is the
// App chat's transcript file.
export function lastPrompt(endpoint, transcript) {
  if (endpoint.app !== "antigravity") {
    try {
      return JSON.parse(fs.readFileSync(stampOf(endpoint), "utf8"));
    } catch {
      return null;
    }
  }
  let lines;
  try {
    lines = fs.readFileSync(transcript, "utf8").split("\n");
  } catch {
    return null;
  }
  let last = null;
  lines.forEach((line, i) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    // the bridge's own deliveries and a new chat's first message aren't the user's
    // (the App wraps what the user typed in <USER_REQUEST>)
    if (e?.type === "USER_INPUT" && typeof e.content === "string" && !/\(bridge (message|chat) /.test(e.content))
      last = { at: i + 1, cleanup: isCleanupCommand(e.content.replace(/^\s*<USER_REQUEST>/, "")) };
  });
  return last;
}
