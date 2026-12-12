// Experimental: hand a prompt to ChatGPT Desktop through the app's own queue
// (see src/codex.mjs).
//   node scripts/codex-thread.mjs --new --model gpt-6-luna [--effort low] [--name N] [--seed S] "prompt"
//   node scripts/codex-thread.mjs --thread <id> "prompt"     (add --no-wake to skip the deep link)
//   node scripts/codex-thread.mjs --thread <id> --list | --clear
// The sandbox and approvals of the chat, as codexSandbox and codexApprovals
// give them (config.json's when not named):
//   --new ... --sandbox read-only --approvals user      made with them, and on record for the cleanup
//   --thread <id> --set-permissions --sandbox ... --approvals ...   set again, in a session of its own

import { createThread, sendToThread, listQueue, clearQueue, setPermissions } from "../src/codex.mjs";
import { codexPermissions, readConfig, SETTINGS, valuesOf } from "../src/config.mjs";
import { remember } from "../src/made.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const flag = (name) => {
  const i = args.indexOf(name);
  return i !== -1 && args.splice(i, 1).length > 0;
};
const isNew = flag("--new");
const model = opt("--model");
const effort = opt("--effort");
const name = opt("--name");
const seed = opt("--seed");
const cwd = opt("--cwd");
let threadId = opt("--thread");
const noWake = flag("--no-wake");
const list = flag("--list");
const clear = flag("--clear");
const setPerms = flag("--set-permissions");
// --sandbox and --approvals take codexSandbox's and codexApprovals' values;
// anything else (or none given after the flag) stops here, before ChatGPT is asked
const setting = (flagName, name) => {
  const i = args.indexOf(flagName);
  if (i === -1) return undefined;
  const value = args.splice(i, 2)[1];
  if (!SETTINGS[name].values.includes(value)) {
    console.error(`${flagName} takes ${valuesOf(name)}, not ${value === undefined ? "nothing" : JSON.stringify(value)}`);
    process.exit(2);
  }
  return value;
};
const cfg = readConfig();
const permissions = codexPermissions({ codexSandbox: setting("--sandbox", "codexSandbox") ?? cfg.codexSandbox, codexApprovals: setting("--approvals", "codexApprovals") ?? cfg.codexApprovals });
const prompt = args.join(" ");
const opts = { debug: !!process.env.DEBUG };

const t0 = Date.now();
const log = (...a) => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);

if (isNew) {
  const r = await createThread({ model, effort, cwd, name, seed, permissions, onCreated: (id) => remember("codex", id, { name, project: cwd }) }, opts);
  threadId = r.threadId;
  log("created", threadId, "model", r.model, "with", JSON.stringify(permissions));
}
if (!threadId) throw new Error("--new or --thread <id> required");
if (setPerms) {
  const r = await setPermissions(threadId, permissions, { wake: !noWake, ...opts });
  log(r.applied ? "set" : `not set (${r.why})`, JSON.stringify(permissions));
}
if (clear) log("cleared", await clearQueue(threadId, opts), "item(s)");
if (prompt) {
  const r = await sendToThread(threadId, prompt, { wake: !noWake, ...opts });
  log("queued", r.queued, noWake ? "(no wake)" : "and woke the app");
}
if (list) log("queue", JSON.stringify(await listQueue(threadId, opts)));
console.log(JSON.stringify({ threadId }));
