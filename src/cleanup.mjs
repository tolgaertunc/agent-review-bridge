// The cleanup command's work with the apps, for the MCP server: which chats
// the bridge made can go, and deleting them. What must stay, the tokens and
// the reservations are the broker's (see op_cleanup_* in broker.mjs).

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dataDir, findAgyCli } from "./platform.mjs";
import { commandOf } from "./headless.mjs";
import { askToDelete } from "./appchats.mjs";
import { madeOf, forget } from "./made.mjs";

// what each word of the command covers
export const KINDS_OF = { codex: ["codex"], gemini: ["gemini-cli", "gemini-app"], all: ["codex", "gemini-cli", "gemini-app"] };
export const LABEL = { codex: "ChatGPT", "gemini-cli": "Gemini (headless)", "gemini-app": "Gemini in the Antigravity App" };

// tests: ChatGPT's threads are <data dir>/fake-threads.json; deleted ones go to fake-deleted.json
const fakeFile = (n) => path.join(dataDir(), n);
const readFake = (n) => {
  try {
    return JSON.parse(fs.readFileSync(fakeFile(n), "utf8"));
  } catch {
    return [];
  }
};
async function withThreads(fn, { deadlineMs } = {}) {
  if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) {
    const list = async () => {
      // (<data dir>/fake-list-delay: the next search takes that many ms)
      const slow = fakeFile("fake-list-delay");
      if (fs.existsSync(slow)) {
        const ms = Number(fs.readFileSync(slow, "utf8")) || 0;
        fs.rmSync(slow, { force: true });
        await new Promise((r) => setTimeout(r, ms));
      }
      return readFake("fake-threads.json").map((t) => ({ id: t.threadId, name: t.name ?? "", forkedFromId: t.forkedFromId ?? null, parentThreadId: t.parentThreadId ?? null }));
    };
    const fake = {
      named: async (term) => (await list()).filter((t) => t.name.includes(term)),
      under: async (id) => {
        const all = await list();
        const out = new Set();
        const walk = (p) => all.filter((k) => k.parentThreadId === p && !out.has(k.id)).forEach((k) => out.add(k.id) && walk(k.id));
        walk(id);
        return [...out].sort();
      },
      info: async (id) => {
        fs.appendFileSync(fakeFile("fake-thread-reads.log"), `${id}\n`); // (tests count the reads)
        return (await list()).find((t) => t.id === id) ?? null;
      },
      remove: async (id) => {
        const left = readFake("fake-threads.json");
        if (!left.some((t) => t.threadId === id)) return { gone: true };
        if (left.some((t) => t.forkedFromId === id)) return { error: `cannot delete thread ${id}: forked history still references it` };
        fs.writeFileSync(fakeFile("fake-threads.json"), JSON.stringify(left.filter((t) => t.threadId !== id && t.parentThreadId !== id)));
        fs.writeFileSync(fakeFile("fake-deleted.json"), JSON.stringify([...readFake("fake-deleted.json"), id]));
        return { ok: true };
      },
    };
    return fn(fake);
  }
  const { withChatgpt, threadsNamed, threadsUnder, threadInfo, deleteThread } = await import("./codex.mjs");
  return withChatgpt((s) => fn({ named: (term) => threadsNamed(s, term), under: (id) => threadsUnder(s, id), info: (id) => threadInfo(s, id), remove: (id) => deleteThread(s, id) }), deadlineMs ? { deadlineMs } : undefined);
}

// The chats that may go: [{ kind, id, name, note }], and what is left alone
// with why. `known` adds what the bridge's state remembers (ChatGPT threads
// it made before the records here, the headless reviewer's conversations);
// `kept` is the broker's set of keys that must stay; `prefix` names the
// ChatGPT threads the bridge makes.
export async function listCleanup({ kinds, known, kept, prefix }) {
  const items = [];
  const left = [];
  const warnings = [];
  if (kinds.includes("codex")) {
    const records = madeOf("codex");
    const mine = new Set([...records.map((m) => m.id), ...(known.codex ?? [])]);
    // all or nothing: a list cut off midway would offer only part of them
    const found = [];
    const kept_ = [];
    try {
      await withThreads(async (t) => {
        const named = await t.named(prefix.replace(/\W+$/, ""));
        const seen = new Map(named.map((x) => [x.id, x]));
        // ones on record the search didn't bring: read on their own
        for (const id of mine) if (!seen.has(id)) seen.set(id, (await t.info(id)) ?? { id, gone: true });
        for (const th of seen.values()) {
          if (th.gone) {
            // its record goes (not one just made: its thread may not be readable yet)
            const r = records.find((x) => x.id === th.id);
            if (r && !kept.has(`codex:${th.id}`) && Date.now() - (r.at ?? 0) > 10 * 60_000) forget("codex", th.id);
            continue;
          }
          if (th.parentThreadId) continue; // a spawned thread goes with the one it belongs to
          const ours = mine.has(th.id);
          const isNamed = th.name.startsWith(prefix);
          // a fork carries its source's name: the user made it, not the bridge
          if (!ours && (!isNamed || th.forkedFromId)) continue;
          // deleting it deletes the threads spawned under it too
          const kids = isNamed && !kept.has(`codex:${th.id}`) ? await t.under(th.id) : [];
          const why = !isNamed ? "renamed by the user" : kept.has(`codex:${th.id}`) ? "in use by a review or auto mode" : kids.some((k) => kept.has(`codex:${k}`)) ? "a thread it spawned is in use" : null;
          if (why) kept_.push({ kind: "codex", id: th.id, name: th.name, why });
          else found.push({ kind: "codex", id: th.id, name: th.name, kids, note: [!ours && "not on record, found by its name", kids.length && `deleted with its spawned thread(s) ${kids.join(", ")}`].filter(Boolean).join("; ") || null });
        }
      });
      items.push(...found);
      left.push(...kept_);
    } catch (e) {
      warnings.push(`ChatGPT's chats couldn't be read, so none of them is on this list (${String(e.message || e).slice(0, 200)}).`);
    }
  }
  if (kinds.includes("gemini-cli")) {
    const ids = new Set([...madeOf("gemini-cli").map((m) => m.id), ...(known.geminiCli ?? [])]);
    for (const id of ids) (kept.has(`gemini-cli:${id}`) ? left : items).push({ kind: "gemini-cli", id, name: null, ...(kept.has(`gemini-cli:${id}`) && { why: "in use by a review or auto mode" }) });
  }
  if (kinds.includes("gemini-app"))
    for (const m of madeOf("gemini-app")) (kept.has(`gemini-app:${m.id}`) ? left : items).push({ kind: "gemini-app", id: m.id, name: null, ...(kept.has(`gemini-app:${m.id}`) && { why: "in use by a review or auto mode" }) });
  return { items, left, warnings };
}

// Deletes the chats taken: [{ key, outcome: "deleted"|"gone"|"failed"|"unknown", why? }]
// (`names` and `kids`: a ChatGPT thread's name and spawned threads as listed,
// both reserved with it; each is checked again right before it goes)
export async function runCleanup(keys, { names = {}, kids = {}, prefix, token }) {
  const out = [];
  const done = (key, r) => out.push({ key, outcome: r.ok ? "deleted" : r.gone ? "gone" : r.unknown ? "unknown" : "failed", ...((r.error || r.unknown) && { why: r.error ?? r.unknown }) });
  const of = (kind) => keys.filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1));
  const codex = of("codex");
  if (codex.length)
    await withThreads(async (t) => {
      for (const id of codex) {
        // as it is right before this one goes (an earlier one may have taken a while)
        const th = await t.info(id);
        if (!th) done(`codex:${id}`, { gone: true });
        else if (!th.name.startsWith(prefix) || (names[id] != null && th.name !== names[id])) done(`codex:${id}`, { error: "renamed since the list was shown: kept" });
        else if (JSON.stringify(await t.under(id)) !== JSON.stringify(kids[id] ?? [])) done(`codex:${id}`, { error: "its spawned threads changed since the list was shown: kept" });
        else done(`codex:${id}`, await t.remove(id));
      }
      // (a minute, and more for a long list: each one is a few reads and a delete)
    }, { deadlineMs: 60_000 + codex.length * 5_000 }).catch((e) => codex.filter((id) => !out.some((o) => o.key === `codex:${id}`)).forEach((id) => done(`codex:${id}`, { error: `ChatGPT couldn't be reached (${e.message || e})` })));
  const bin = of("gemini-cli").length ? findAgyCli() : null;
  for (const id of of("gemini-cli")) {
    if (!bin) {
      done(`gemini-cli:${id}`, { error: "Google's Antigravity CLI (agy) isn't found" });
      continue;
    }
    // flags first: after an id, agy takes "--yes" for another id (measured)
    const [cmd, args] = commandOf(bin, ["conversations", "clean", "--yes", id]);
    try {
      await promisify(execFile)(cmd, args, { timeout: 30_000 });
      done(`gemini-cli:${id}`, { ok: true });
    } catch (e) {
      const why = `${e.stderr ?? ""}${e.stdout ?? ""}${e.message ?? ""}`;
      // gone only when agy says so of this very id
      done(`gemini-cli:${id}`, why.includes(`"${id}" not found`) ? { gone: true } : { error: why.trim().slice(0, 300) });
    }
  }
  for (const id of of("gemini-app")) done(`gemini-app:${id}`, await askToDelete(id, token));
  for (const o of out) if (o.outcome === "deleted" || o.outcome === "gone") forget(o.key.slice(0, o.key.indexOf(":")), o.key.slice(o.key.indexOf(":") + 1));
  return out;
}
