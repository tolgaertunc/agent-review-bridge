// On-disk broker state. Only the owner replaces a saved image or removes a pending one.
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./platform.mjs";
import { testNumber } from "./common.mjs";

export const DATA_DIR = dataDir();
export const STATE_FILE = path.join(DATA_DIR, "state.json");
// The state kept beside it while state.json can't be replaced (Windows: another
// process has it open). Only the broker reads or writes it; hooks only look
// whether it is there (see hook.mjs), so it is never held open by them.
export const PENDING_FILE = `${STATE_FILE}.pending`;

// Windows refuses to replace a file another process has open (EPERM, EBUSY,
// EACCES); the hooks and listeners only hold state.json for a moment, so the
// rename is tried again for about a second
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
const waitSync = (ms) => Atomics.wait(waitBuffer, 0, 0, ms);
const saveRetryMs = () => testNumber("SAVE_RETRY_MS", 50);
export function renameRetry(from, to, tries = 20) {
  for (let i = 0; ; i++) {
    try {
      renameFault(to);
      return fs.renameSync(from, to);
    } catch (e) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(e.code) || i >= tries) throw e;
      waitSync(saveRetryMs());
    }
  }
}
// a whole file written beside, then put in place: true, or what failed
export function writeReplace(file, text, tries) {
  try {
    fs.writeFileSync(`${file}.tmp`, text);
    renameRetry(`${file}.tmp`, file, tries);
    return true;
  } catch (e) {
    return e;
  }
}
// (tests: AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL for state.json and
// AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL for the image beside it make the next
// N renames, or "always" every rename, fail as Windows does; "after:K:" lets K
// go through first)
const faults = {};
function renameFault(to) {
  const name = to === STATE_FILE ? "AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL" : to === PENDING_FILE ? "AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL" : null;
  const v = name && process.env[name];
  if (!v) return;
  if (faults[name]?.v !== v) {
    const after = /^after:(\d+):(.*)$/.exec(v);
    const spec = after ? after[2] : v;
    faults[name] = { v, skip: after ? Number(after[1]) : 0, left: spec === "always" ? Infinity : Number(spec) || 0 };
  }
  const f = faults[name];
  if (f.skip > 0) f.skip--;
  else if (f.left-- > 0) throw Object.assign(new Error("rename refused (test)"), { code: "EPERM" });
}
// (tests: AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL refuses the next N removals
// of the image beside state.json)
function pendingRmFault() {
  const name = "AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL";
  const v = process.env[name];
  if (!v) return;
  if (faults[name]?.v !== v) faults[name] = { v, left: Number(v) || 0 };
  if (faults[name].left-- > 0) throw Object.assign(new Error("removal refused (test)"), { code: "EPERM" });
}

export function removePending(keepUnread) {
  pendingRmFault();
  if (!keepUnread) {
    fs.rmSync(PENDING_FILE, { force: true });
    return null;
  }
  const aside = `${PENDING_FILE}.unread-${Date.now()}`;
  try {
    fs.renameSync(PENDING_FILE, aside);
    return aside;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// (tests: AGENT_REVIEW_BRIDGE_TEST_READ_FAIL, a list of file names such as
// "state.json.pending", makes reading them fail as if another program had
// them open)
function readFault(file) {
  const v = process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
  if (v && v.split(",").includes(path.basename(file))) throw Object.assign(new Error("read refused (test)"), { code: "EBUSY" });
}
// The state as last kept: state.json, or the image a save wrote beside it
// when state.json couldn't be replaced; whichever has the higher saveSeq (a
// count of saves, kept in the state: later is higher whatever the clock).
// Reading only: the owner that holds the port tidies (see adopt).
// What a file holds: { img } (a state), { missing }, { busy } (it can't be
// read for now: in use, or no access; it may hold the latest state) or
// { damaged } (read, but not a state)
export const imageOf = (file) => {
  let text;
  try {
    readFault(file);
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { missing: true };
    if (e.code === "EISDIR") return { damaged: true };
    return { busy: String(e.code || e.message || e) };
  }
  try {
    const img = JSON.parse(text);
    return img && typeof img === "object" && !Array.isArray(img) ? { img } : { damaged: true };
  } catch {
    return { damaged: true };
  }
};
const readImage = (file) => imageOf(file).img ?? null;
export function newestImage() {
  const main = readImage(STATE_FILE);
  const pending = readImage(PENDING_FILE);
  return pending && (pending.saveSeq ?? 0) > (main?.saveSeq ?? 0) ? pending : main;
}

// Give a transient filesystem lock a moment to clear at ownership handover.
export function waitForReadableState() {
  const unsettled = () => {
    const pend = imageOf(PENDING_FILE);
    return !!(imageOf(STATE_FILE).busy || pend.busy || pend.damaged);
  };
  for (let i = 0; i < 20 && unsettled(); i++) waitSync(50);
}
