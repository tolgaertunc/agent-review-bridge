// Gemini chats the bridge makes in the Antigravity App: how they are kept
// read-only, and how a chat is asked for and made. The MCP server asks
// (askForChat), the App's sidecar makes it (makeChats), the Stop hook says how
// the new chat's first turn went (seedEnded).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dataDir, antigravityConfigDir } from "./platform.mjs";
import { tempFolders } from "./headless.mjs";
import { SIDECAR, CHAT_ID } from "./antigravity.mjs";
import { readConfig } from "./config.mjs";
import { REVIEWER_BRIEF, EVERY_TURN_BRIEF, sleep, errText, testNumber } from "./common.mjs";
import { absent, readJson } from "./files.mjs";
import { renameRetry } from "./state-files.mjs";

// <uuid>.json asked for, .taken being made, .seed.json its first turn ended,
// .done.json made or refused
const NEW = path.join(dataDir(), "antigravity-new");
// one file per chat made here, named by its id: the project it is in
const MADE = path.join(dataDir(), "antigravity-made");

// whole or not at all: the other side may be reading
const put = (f, value) => {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    renameRetry(tmp, f);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
};

async function answered(at, waitMs, notTaken, notFinished, notWithdrawn) {
  const done = () => {
    const r = readJson(at(".done.json"));
    if (r) fs.rmSync(at(".done.json"), { force: true });
    return r;
  };
  for (const end = Date.now() + waitMs; Date.now() < end; await sleep(200)) {
    const r = done();
    if (r) return r;
  }
  try {
    fs.unlinkSync(at(".json")); // not taken: it won't be
    return notTaken;
  } catch (e) {
    return done() ?? (absent(e) ? notFinished : notWithdrawn);
  }
}

export const madeIn = (id) => (CHAT_ID.test(id ?? "") ? (readJson(path.join(MADE, id.toLowerCase()))?.project ?? null) : null);

// ------------------------------------------------------------- read-only
// A chat made here can't change files with the App's file tools; the rest is
// told to it. With antigravityApprovals "user", leaving the App's terminal
// sandbox asks the user first (measured), and such a wait isn't seen by the
// bridge; with "auto" it doesn't ask. The App gives a sidecar a project of its
// own, which the chats it makes belong to, and these rules go there: nothing
// else of the user's is touched, and nothing is refused or held back if they
// can't be set.
const PRESETS = { user: "AGENT_PERMISSION_PRESET_DEFAULT", auto: "AGENT_PERMISSION_PRESET_AUTO" };
const approvals = () => readConfig().antigravityApprovals;
const DENY = ["write_file(*)", ...tempFolders().map((p) => `write_file(${p})`)];

// Puts the rules into that project if they aren't there, and leaves what else
// is (say, something the user allowed in such a chat). Before a chat is made,
// and before every message to one. True when the user wants to be asked but the
// App couldn't be set to: the chat is told then.
let settled = 0; // when the App has surely seen what was last written (it watches the file)
export async function keepReadOnly(project) {
  const asked = approvals();
  let notSet = false;
  try {
    const file = path.join(antigravityConfigDir(), "projects", `${path.basename(String(project))}.json`);
    const p = readJson(file);
    if (p?.sidecar?.sidecarId !== SIDECAR) return !p && asked === "user"; // no other project is touched
    const rules = p.permissionGrants?.permissionGrants ?? {};
    const had = Array.isArray(rules.deny) ? rules.deny : [];
    const deny = [...had, ...DENY.filter((r) => !had.includes(r))];
    // "user" only makes leaving the sandbox ask; without a sandbox it would
    // make every command ask, so then the user's own preset holds
    const { permissionPreset: preset, ...settings } = p.settings ?? {};
    const sandbox = readJson(path.join(antigravityConfigDir(), "config.json"))?.userSettings?.enableTerminalSandbox === true;
    const want = asked === "auto" || sandbox ? PRESETS[asked] : Object.values(PRESETS).includes(preset) ? undefined : preset;
    if (deny.length !== had.length || want !== preset) {
      notSet = asked === "user" && want !== preset;
      put(file, { ...p, permissionGrants: { ...p.permissionGrants, permissionGrants: { ...rules, deny }, v2Migrated: true }, settings: { ...settings, ...(want && { permissionPreset: want }) } });
      notSet = false;
      settled = Date.now() + testNumber("RULES_MS", 1000);
    }
  } catch {
    // the chat is told to be read-only all the same
  }
  // (also while another chat or message waits for what it wrote)
  if (Date.now() < settled) await sleep(settled - Date.now());
  return notSet;
}

// --------------------------------------------------------- making a chat
// The first thing a new chat is told: the bridge's own fixed words, nothing of
// the other agent's. Its turn shows that the App, the model and the hooks work
// before any review goes there.
const seedText = (uuid, everyTurn) =>
  `(bridge chat ${uuid}) ${everyTurn ? EVERY_TURN_BRIEF : REVIEWER_BRIEF} ` +
  "Review read-only: don't change the user's files. " +
  (approvals() === "auto"
    ? "Run what the review needs without asking (tests, other repositories), outside the sandbox if it has to be. If something doesn't work, go on without it and say in your answer what you couldn't check. "
    : "Reading and git work without asking. If a review really needs more, ask for it: the user may be there to approve; if they aren't, go on without it and say in your answer what you couldn't check. ") +
  "There is nothing to review yet: reply with one line, ready.";
const SEED = /\(bridge chat ([0-9a-f-]{36})\)/;

// From the MCP server: { id, model } or { refused }. (Not longer than the
// apps wait for a tool.)
export async function askForChat({ model = null, title, everyTurn = false }) {
  const uuid = crypto.randomUUID();
  const at = (ext) => path.join(NEW, `${uuid}${ext}`);
  put(at(".json"), { model, title, everyTurn });
  return answered(
    at,
    testNumber("CHAT_WAIT_MS", 50_000),
    { refused: "the Antigravity App didn't make the chat in time. Is it open, with the bridge's plugin turned on?" },
    { refused: "the Antigravity App began to make the chat but didn't finish in time; that chat isn't used." },
    { refused: "the Antigravity App didn't answer in time and the request couldn't be withdrawn." },
  );
}

// From the sidecar, again and again: takes what was asked for and makes it.
// `api` runs agentapi: { out } or { error }.
export function makeChats(api, project) {
  let names = [];
  try {
    names = fs.readdirSync(NEW);
  } catch {
    return; // none was ever asked for
  }
  for (const n of names) {
    const f = path.join(NEW, n);
    try {
      // asked for too long ago, or left over: whoever asked has given up
      if (Date.now() - fs.statSync(f).mtimeMs > testNumber("CHAT_OLD_MS", 120_000)) fs.rmSync(f, { force: true });
      else if (/^[0-9a-f-]{36}\.json$/.test(n)) {
        const uuid = n.slice(0, 36);
        fs.renameSync(f, path.join(NEW, `${uuid}.taken`)); // by one sidecar only
        make(api, project, uuid)
          .catch((e) => ({ refused: `the chat couldn't be made (${e.message || e}).` }))
          .then((r) => {
            put(path.join(NEW, `${uuid}.done.json`), r);
            for (const ext of [".taken", ".seed.json"]) fs.rmSync(path.join(NEW, uuid + ext), { force: true });
          })
          .catch(() => {}); // whoever asked hears that it took too long
      }
    } catch {
      // taken back, or taken by another
    }
  }
}

async function make(api, project, uuid) {
  const asked = readJson(path.join(NEW, `${uuid}.taken`));
  if (!asked) return { refused: "the request couldn't be read." };
  await keepReadOnly(project);
  const r = await api(["new-conversation", ...(asked.model ? [`--model=${asked.model}`] : []), `--title=${asked.title}`, seedText(uuid, asked.everyTurn)]);
  const id = String(r.out?.response?.newConversation?.conversationId ?? "").toLowerCase();
  if (!CHAT_ID.test(id)) return { refused: `the Antigravity App didn't make a chat (${r.error ?? "no id came back"}).` };
  put(path.join(MADE, id), { project });
  const seed = path.join(NEW, `${uuid}.seed.json`);
  for (const end = Date.now() + testNumber("CHAT_WAIT_MS", 50_000); Date.now() < end; await sleep(200)) {
    const s = readJson(seed);
    if (!s) continue;
    if (s.id !== id) return { refused: "the Antigravity App reported another chat." };
    if (s.failed) return { refused: `the new chat's first turn in the Antigravity App failed (${s.failed}).` };
    if (asked.model && s.model !== asked.model) return { refused: `the Antigravity App used ${s.model ?? "an unknown model"} instead of ${asked.model}; that chat isn't used.` };
    return { id, model: s.model ?? null };
  }
  return { refused: "the new chat's first turn in the Antigravity App didn't end in time; that chat isn't used." };
}

// ------------------------------------------------------------- deleting
// The cleanup command deletes the App chats the bridge made through the
// sidecar, which has what the App's own server needs: <id>.json asked for,
// .taken being deleted, .done.json the outcome ({ ok }, { gone } or { error });
// { unknown } when it was taken but no outcome came in time.
const DEL = path.join(dataDir(), "antigravity-delete");
export const isMade = (id) => CHAT_ID.test(id ?? "") && fs.existsSync(path.join(MADE, id.toLowerCase()));

export async function askToDelete(id, token) {
  const at = (ext) => path.join(DEL, `${id}${ext}`);
  fs.rmSync(at(".done.json"), { force: true });
  put(at(".json"), { at: Date.now(), token });
  return answered(
    at,
    deleteWait(),
    { error: "the Antigravity App didn't take the request in time. Is it open, with the bridge's plugin turned on?" },
    { unknown: "the Antigravity App began to delete the chat but didn't say how it went; it may still be deleted" },
    { unknown: "the Antigravity App didn't answer in time and the delete request couldn't be withdrawn; the chat may still be deleted" },
  );
}
const deleteWait = () => testNumber("DELETE_WAIT_MS", 90_000);

// From the sidecar: `remove(id)` deletes one chat through the App's server.
// Only a chat the bridge made, whatever the request says.
export function deleteChats(remove) {
  let names = [];
  try {
    names = fs.readdirSync(DEL);
  } catch {
    return;
  }
  for (const n of names) {
    const f = path.join(DEL, n);
    let age = 0;
    try {
      age = Date.now() - fs.statSync(f).mtimeMs;
    } catch {
      continue;
    }
    // whoever asked has given up (a request), or never came back (an outcome)
    if ((n.endsWith(".json") && !n.endsWith(".done.json") && age > deleteWait()) || age > 10 * 60_000) {
      fs.rmSync(f, { force: true });
      continue;
    }
    const id = n.slice(0, -5);
    if (!n.endsWith(".json") || n.endsWith(".done.json")) continue;
    try {
      fs.renameSync(f, path.join(DEL, `${id}.taken`)); // by one sidecar only
    } catch {
      continue;
    }
    const asked = readJson(path.join(DEL, `${id}.taken`));
    (isMade(id) ? remove(id, asked?.token) : Promise.resolve({ error: "it isn't a chat the bridge made" }))
      .catch((e) => ({ error: errText(e).slice(0, 300) }))
      .then((r) => {
        put(path.join(DEL, `${id}.done.json`), r);
        fs.rmSync(path.join(DEL, `${id}.taken`), { force: true });
      })
      .catch(() => {});
  }
}

// From the Stop hook: the end of a new chat's first turn, if this is one
export function seedEnded(input, failed) {
  const uuid = SEED.exec(input.lastUserInput ?? "")?.[1];
  if (!uuid || !CHAT_ID.test(uuid) || !fs.existsSync(path.join(NEW, `${uuid}.taken`))) return;
  put(path.join(NEW, `${uuid}.seed.json`), { id: String(input.conversationId).toLowerCase(), model: input.modelName || null, failed: failed ? [input.terminationReason, input.error].filter(Boolean).join(": ").slice(0, 300) : null });
}
