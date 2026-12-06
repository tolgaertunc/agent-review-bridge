// The user's settings for the bridge: <config dir>/config.json, next to
// rules.md. Unknown or invalid values fall back to the defaults (codexWake's
// to the value last read, see readConfig). No file means
// the defaults; a file that is there but can't be read, or isn't a JSON
// object, is never taken for "no settings": the last settings this process
// read stay in force, the problem is reported (readConfig().error, shown by
// bridge_status and doctor), and nothing is written over it.

import fs from "node:fs";
import path from "node:path";
import { configDir } from "./platform.mjs";

const OPEN = ["ask", "always"];
// auto mode: the agent asks at the moments that matter, or every turn is
// reviewed on its own
const AUTO_REVIEWS = ["key-moments", "every-turn"];
// may a Gemini reviewer search the web
const ON_OFF = ["on", "off"];
// does a message for a Codex thread wake ChatGPT Desktop ("never": for the
// Codex CLI, whoever has the thread open runs it)
const WAKE = ["auto", "never"];
const DEFAULTS = { openClosedApps: "ask", autoReviews: "key-moments", geminiWebSearch: "on", codexWake: "auto" };

export const configFile = () => path.join(configDir(), "config.json");

// What the file holds: { raw, found } (raw {} with no file), or { raw: {},
// error } when it is there but unusable
function readRaw() {
  let text;
  try {
    text = fs.readFileSync(configFile(), "utf8");
  } catch (e) {
    return e.code === "ENOENT" ? { raw: {}, found: false } : { raw: {}, error: `can't be read (${e.code ?? e.message})` };
  }
  try {
    // (a byte order mark, as PowerShell writes one, isn't part of the JSON)
    const raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { raw, found: true } : { raw: {}, error: "isn't a JSON object" };
  } catch (e) {
    return { raw: {}, error: `isn't valid JSON (${e.message})` };
  }
}

// the settings last read from a usable file, and the last valid codexWake, in
// this process
let lastGood = null;
let lastWake = null;

export function readConfig() {
  const { raw: read, found, error } = readRaw();
  if (found) lastGood = read;
  else if (!error) lastGood = null;
  const raw = error ? (lastGood ?? {}) : read;
  // (an "error" the user put in the file isn't a problem reading it)
  const { error: _, ...settings } = raw;
  // codexWake decides whether ChatGPT Desktop is opened, so it is never
  // guessed: unset is "auto"; an unknown value or a file that can't be used
  // keeps the value last read, and with none it is null (unknown): messages
  // for ChatGPT chats then wait until it's known
  const wakeBad = raw.codexWake !== undefined && !WAKE.includes(raw.codexWake);
  if (!error && !wakeBad) lastWake = raw.codexWake ?? DEFAULTS.codexWake;
  const problem = error ?? (wakeBad ? `has codexWake ${JSON.stringify(raw.codexWake)} (only "auto" or "never")` : null);
  const kept = [
    error && (lastGood ? "the settings last read from it are kept" : "the defaults are used"),
    lastWake === null ? "messages for ChatGPT chats wait" : wakeBad && !error && `codexWake stays ${JSON.stringify(lastWake)}, as last read`,
  ].filter(Boolean);
  return {
    ...settings,
    openClosedApps: OPEN.includes(raw.openClosedApps) ? raw.openClosedApps : DEFAULTS.openClosedApps,
    autoReviews: AUTO_REVIEWS.includes(raw.autoReviews) ? raw.autoReviews : DEFAULTS.autoReviews,
    // (false means off too: taking it for an invalid value would turn it on)
    geminiWebSearch: raw.geminiWebSearch === false ? "off" : ON_OFF.includes(raw.geminiWebSearch) ? raw.geminiWebSearch : DEFAULTS.geminiWebSearch,
    codexWake: lastWake,
    ...(problem && { error: `${configFile()} ${problem}; ${kept.join(", and ")} until it's fixed` }),
  };
}

// Keeps whatever else the user put in the file; refuses to replace a file it
// can't read
export function writeConfig(patch) {
  const { raw, error } = readRaw();
  if (error) throw new Error(`${configFile()} ${error}: nothing was changed; fix or remove the file first`);
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify({ ...raw, ...patch }, null, 2) + "\n");
}
