// The user's settings for the bridge: <config dir>/config.json, next to
// rules.md. Unknown or invalid values fall back to the defaults (codexWake's
// to the value last read, see readConfig). No file means
// the defaults; a file that is there but can't be read, or isn't a JSON
// object, is never taken for "no settings": the last settings this process
// read stay in force, the problem is reported (readConfig().error, shown by
// bridge_status and doctor), and nothing is written over it.

import fs from "node:fs";
import path from "node:path";
import { configDir, chatgptDesktopInstalled } from "./platform.mjs";

// who answers the approval requests of a ChatGPT chat the bridge makes: the
// user, or ChatGPT's own approval reviewer ("approve for me")
const APPROVALS = { user: "user", auto: "auto_review" };

// Every setting: the values it takes, and its default (none: not set).
// `unclear`: what holds instead of the default when the user's choice can't be
// told (a value it doesn't take, a file that can't be used)
export const SETTINGS = {
  openClosedApps: { values: ["ask", "always"], standard: "ask" },
  // auto mode: the agent asks at the moments that matter, or every turn is
  // reviewed on its own
  autoReviews: { values: ["key-moments", "every-turn"], standard: "key-moments" },
  // may a Gemini reviewer search the web
  geminiWebSearch: { values: ["on", "off"], standard: "on" },
  // does a message for a Codex thread wake ChatGPT Desktop ("never": for the
  // Codex CLI, whoever has the thread open runs it)
  codexWake: { values: ["auto", "never"], standard: "auto" },
  // the sandbox of a ChatGPT chat the bridge makes (ChatGPT's own names)
  codexSandbox: { values: ["read-only", "workspace-write", "danger-full-access"], standard: "read-only" },
  codexApprovals: { values: Object.keys(APPROVALS), standard: "user" },
  // the same for a Gemini chat it makes in the Antigravity App, as the App's
  // presets: Request Review, Auto or Turbo
  antigravityApprovals: { values: ["user", "auto", "turbo"], standard: "turbo", unclear: "user" },
  // may chats that review for another chat read the user's chats
  readChatsInReviewers: { values: ["allow"] },
  // may the bridge automate Claude Desktop on macOS and Windows (creating chats, UI probes,
  // and background listener recovery)
  claudeDesktopAutomation: { values: ["off", "on"], standard: "off" },
};
export const DEFAULTS = Object.fromEntries(Object.entries(SETTINGS).flatMap(([name, { standard }]) => (standard === undefined ? [] : [[name, standard]])));
// a setting's values, to name them: "a", "b" or "c"
export const valuesOf = (name) => SETTINGS[name].values.map((v) => JSON.stringify(v)).join(", ").replace(/, (?=[^,]*$)/, " or ");
// (geminiWebSearch false means off too: taking it for an invalid value would
// turn it on)
const meant = (name, value) => (name === "geminiWebSearch" && value === false ? "off" : value);
const takes = (name, value) => value === undefined || SETTINGS[name].values.includes(meant(name, value));
const unclear = (name) => SETTINGS[name].unclear ?? SETTINGS[name].standard;
const inForce = (name, value) => (value === undefined ? SETTINGS[name].standard : takes(name, value) ? meant(name, value) : unclear(name));

export const configFile = () => path.join(configDir(), "config.json");
const asText = (settings) => JSON.stringify(settings, null, 2) + "\n";

// What the file holds: { raw, found } (raw {} with no file), or { raw: {},
// error, kind } when it is there but unusable: kind "unreadable" (no access,
// a folder, ...) or "json"
function readRaw() {
  let text;
  try {
    text = fs.readFileSync(configFile(), "utf8");
  } catch (e) {
    // (a link whose target is gone isn't "no file": the user had settings there)
    if (e.code === "ENOENT" && fs.lstatSync(configFile(), { throwIfNoEntry: false })) return { raw: {}, error: "is a link whose target isn't there", kind: "unreadable" };
    return e.code === "ENOENT" ? { raw: {}, found: false } : { raw: {}, error: `can't be read (${e.code ?? e.message})`, kind: "unreadable" };
  }
  try {
    // (a byte order mark, as PowerShell writes one, isn't part of the JSON)
    const raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { raw, found: true } : { raw: {}, error: "isn't a JSON object", kind: "json" };
  } catch (e) {
    return { raw: {}, error: `isn't valid JSON (${e.message})`, kind: "json" };
  }
}

// the settings last read from a usable file, and the last valid codexWake, in
// this process
let lastGood = null;
let lastWake = null;

// codexWake as it acts on this computer: "auto" wakes ChatGPT Desktop only
// where it is found (its own codex where the app installs it), and
// otherwise (the Codex CLI alone, or a Desktop installed somewhere else)
// acts as "never", set in config.json or not. Which codex the bridge runs
// (AGENT_REVIEW_BRIDGE_CODEX_BIN) doesn't count. Unknown (null) stays
// unknown. Looked at each time: Desktop may be installed meanwhile.
export const wakeHere = (wake = readConfig().codexWake) => (wake === "auto" && !chatgptDesktopInstalled() ? "never" : wake);

// Why something for a Codex chat waits or isn't sent while codexWake is
// unknown, with readConfig's error
export const wakeUnknown = (error) => `whether to wake ChatGPT Desktop isn't known (${error})`;

export function readConfig() {
  const { raw: read, found, error, kind } = readRaw();
  if (found) lastGood = read;
  else if (!error) lastGood = null;
  const raw = error ? (lastGood ?? {}) : read;
  const lost = !!error && !lastGood;
  // codexWake decides whether ChatGPT Desktop is opened, so it is never
  // guessed: unset is "auto"; an unknown value or a file that can't be used
  // keeps the value last read, and with none it is null (unknown): messages
  // for ChatGPT chats then wait until it's known
  const wakeBad = !takes("codexWake", raw.codexWake);
  if (!error && !wakeBad) lastWake = raw.codexWake ?? DEFAULTS.codexWake;
  const problem = error ?? (wakeBad ? `has codexWake ${JSON.stringify(raw.codexWake)} (only ${valuesOf("codexWake")})` : null);
  const kept = [
    error && (lastGood ? "the settings last read from it are kept" : 'the defaults are used, but antigravityApprovals is "user"'),
    lastWake === null ? "messages for ChatGPT chats wait" : wakeBad && !error && `codexWake stays ${JSON.stringify(lastWake)}, as last read`,
  ].filter(Boolean);
  // (an "error" the user put in the file isn't a problem reading it, nor are
  // the other names used for one below)
  const { error: _, errorKind: _kind, invalid: _invalid, ...settings } = raw;
  // values a setting doesn't take, for doctor: its default is used instead, or `unclear`
  // (codexWake's is in `error`)
  const invalid = Object.fromEntries(Object.keys(SETTINGS).flatMap((name) => (name === "codexWake" || takes(name, raw[name]) ? [] : [[name, raw[name]]])));
  return {
    ...settings,
    ...Object.fromEntries(Object.keys(SETTINGS).map((name) => [name, lost ? unclear(name) : inForce(name, raw[name])])),
    codexWake: lastWake,
    ...(Object.keys(invalid).length && { invalid }),
    // and what's wrong, for what to fix: "unreadable", "json", or (the file
    // is fine as JSON) "codexWake"
    ...(problem && { error: `${configFile()} ${problem}; ${kept.join(", and ")} until it's fixed`, errorKind: kind ?? "codexWake" }),
  };
}

// What codexSandbox and codexApprovals ask of a ChatGPT chat the bridge made,
// as ChatGPT's app-server takes them when it makes the chat (thread/start)
// and when it loads it again before each message (thread/resume), since
// ChatGPT Desktop may change a chat's sandbox meanwhile. The approval policy
// is always given, so one the chat would otherwise take from the app (as
// "never") doesn't hold.
export function codexPermissions({ codexSandbox, codexApprovals } = readConfig()) {
  return { sandbox: codexSandbox, approvalPolicy: "on-request", approvalsReviewer: APPROVALS[codexApprovals] };
}
// why they couldn't be set, for a chat another process has loaded
export const openElsewhere = (error) => `another process, usually ChatGPT Desktop, has this chat open (${error})`;
// what a message fails with when they couldn't be set before it
export const NOT_SET = "not sent: the chat's sandbox and approvals (codexSandbox, codexApprovals in config.json) couldn't be set";

// Keeps whatever else the user put in the file; refuses to replace a file it
// can't read
export function writeConfig(patch) {
  const { raw, error } = readRaw();
  if (error) throw new Error(`${configFile()} ${error}: nothing was changed; fix or remove the file first`);
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(configFile(), asText({ ...raw, ...patch }));
}

// The file a new install starts with: the defaults written out, so the user
// sees what can be set and where. Only when there is none: a file that is
// there is the user's, even one that can't be read, and stays as it is.
// true when it was made now.
export function createConfig() {
  fs.mkdirSync(configDir(), { recursive: true });
  try {
    // (in one step: made only if nothing is there, whatever runs meanwhile)
    fs.writeFileSync(configFile(), asText(DEFAULTS), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}
