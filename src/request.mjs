// The review request, built from the paths the work changed: what is asked,
// and where the reviewer finds the changes itself. One form for every review:
// bridge_review (the MCP server) and auto mode's review of each turn (built
// by the broker) differ only in who writes the request.

import fs from "node:fs";
import path from "node:path";
import { MAX_DIFF, MAX_TEXT, REVIEWER_ROLE, errText } from "./common.mjs";
import { AUTO_REVIEWER, EVERY_TURN_ROLE } from "./auto.mjs";
import { pathInfo, usableBase, reviewSummary, pathCommand, pathDiff, fullChanges, fingerprint, REVIEW_STATUS, REVIEW_SHELLS } from "./git.mjs";

// A command as the request shows it: one sh block, or on Windows one block
// per shell the reviewer may run it in (labeled), from build(shell)
export function commandBlocks(build, shells = REVIEW_SHELLS) {
  if (shells.length === 1) return "```sh\n" + build(shells[0]) + "\n```";
  const label = { posix: "In bash (Claude Code on Windows runs Git Bash):\n```sh\n", powershell: "In PowerShell (ChatGPT on Windows runs PowerShell):\n```powershell\n" };
  return shells.map((sh) => label[sh] + build(sh) + "\n```").join("\n");
}

// what one review request may take of a message, leaving room for the
// bridge's own header and footer and a round's heading
export const REQUEST_ROOM = MAX_TEXT - 4_000;

// What a plan is reviewed for, sent with the plan (the reviewer thread may be
// one that was briefed for code)
export const PLAN_GUIDE =
  "This is a plan, not finished work: check it reaches the goal; missing or misordered steps; risks; simpler options; scope creep; how the result will be checked.";

// A review asked for with bridge_review: the requester's text, and where the
// reviewer finds the changes itself. Nothing is pasted unless asked
// (include_diff): per path, its new files and the command that shows the
// changes. In auto mode a path is compared from the commit it was
// last approved on (or entered on), and its content at this moment is
// recorded, so an approval covers exactly what was asked about.
// (`each`: the next round of a review with several reviewers: one text per
// reviewer, each with its own earlier answers, from one read of the paths)
// (`patchDir`: a reviewer with no shell is among them: each git path's
// complete changes are written there too, as a file the request names, never
// cut; if they can't be, the request is refused, or with `patchOptional`, for
// reviewers that have a shell, goes without the file)
export function reviewRequest({ side, request, plan, paths, folder, includeDiff, auto, previous, each, patchDir, patchOptional, scope }) {
  const { list, focus } = reviewPaths({ paths, plan, folder, auto, scope });
  return buildRequest({
    patchDir,
    patchOptional,
    title: plan ? `Plan review requested by ${side}:` : `Review requested by ${side}:`,
    request: request.trim(),
    previous,
    each,
    plan,
    auto,
    list,
    focus,
    includeDiff,
    intro: "If you can't read a path, say so: the requester will send the changes as text.",
    tooBig: (n) => `This review doesn't fit one message (${n} paths). Split it into smaller reviews, or shorten the request.`,
  });
}

// The review of one turn that auto mode sends on its own, in the same form:
// the bridge writes the request (what the user asked, the agent's final
// message), and the turn's own changes come as a summary and the command
// that shows them, between the snapshots of its start and its end. With no
// tracked path, the turn's own folder is used (and recorded).
export function turnRequest({ chat, turnId, prompt, fixTurn, startUnseen, heading, previous, lastMessage, summary, command, patch, gone, tracked = {}, folder, omitApproved = false, otherChanges = [], scopeUncertain, patchDir }) {
  // (each command runs git to be made: once, whatever layouts are tried)
  const made = (change) => ({ ...change, commands: change.summary && commandBlocks(change.command) });
  const own = made({ folder, summary, command, patch, gone });
  const others = otherChanges.map(made);
  const changes = (patches) =>
    others.length
      ? [own, ...others]
          .filter((change) => change.summary !== "")
          .map((change) => `${change.folder}:\n${turnChanges(change, patches)}`)
          .join("\n\n")
      : turnChanges({ ...own, summary: scopeUncertain && !summary ? null : summary }, patches);
  return buildRequest({
    ...turnIntro({ chat, turnId, prompt, fixTurn, startUnseen, heading, lastMessage }),
    previous,
    auto: { paths: tracked },
    roles: [EVERY_TURN_ROLE],
    turn: (patches) => scopeUncertain ? `${changes(patches)}\n\nThe current directory's relationship to the project could not be checked. This review may be missing changes there.` : changes(patches),
    list: turnPaths(tracked, folder),
    omitApproved,
    patchDir,
    patchOptional: true,
    intro: "If you can't read a path, say so in your answer.",
    tooBig: (n) => `the review of this turn doesn't fit one message (${n} tracked paths)`,
  });
}

// The same turn when its review couldn't be put together (`why`: an error, a
// timeout, too big): what was asked and answered, in full, without the
// turn's changes and with each path named only, so the bridge runs no git
// for it. Its approval approves no content (no paths recorded). Paths that
// don't fit one message are counted, never dropped silently: the reviewer can
// ask for them. (Refused only if what was asked and answered can't fit, which
// their own caps rule out.)
export function minimalTurnRequest({ chat, turnId, prompt, fixTurn, startUnseen, heading, previous, lastMessage, tracked = {}, folder, why }) {
  const { title, request } = turnIntro({ chat, turnId, prompt, fixTurn, startUnseen, heading, lastMessage });
  const list = turnPaths(tracked, folder);
  const base = [title, request, REVIEWER_ROLE, EVERY_TURN_ROLE, earlier(previous), AUTO_REVIEWER, `This turn's own changes: not available (the bridge couldn't put them together: ${why}).`]
    .filter(Boolean)
    .join("\n\n");
  if (!list.length) return base.length <= REQUEST_ROOM ? { text: base, reqPaths: [] } : { error: "even without its changes, the review doesn't fit one message" };
  const intro =
    "Where the changes are: the bridge couldn't list them, so read them yourself, read-only, in these paths (in a git repository, git status and git diff show them). " +
    "Don't open secret files (.env*, keys, certificates, credentials). An approval of this review approves no content: the next review covers these paths again.";
  const more = (n) => `- … and ${n} more tracked path${n === 1 ? "" : "s"} that don't fit one message: ask the requester for them (bridge_send) if you need them.`;
  // as many paths as fit, with room kept for the count of the rest
  let room = REQUEST_ROOM - base.length - 2 - intro.length - 1 - more(list.length).length - 1;
  const shown = [];
  for (const p of list) {
    if (room < p.length + 3) break;
    shown.push(`- ${p}`);
    room -= p.length + 3;
  }
  if (room < 0) return { error: "even without its changes, the review doesn't fit one message" };
  const where = [intro, ...shown, shown.length < list.length && more(list.length - shown.length)].filter(Boolean).join("\n");
  return { text: `${base}\n\n${where}`, reqPaths: [] };
}

// How a turn's review begins: whose turn, what the user asked (or who
// started it), and the agent's final message
function turnIntro({ chat, turnId, prompt, fixTurn, startUnseen, heading, lastMessage }) {
  const asked =
    prompt?.trim() ||
    (fixTurn
      ? "(None: this turn answers your previous review's changes requested.)"
      : startUnseen
        ? "(Not known: this way of reviewing was turned on during this turn.)"
        : "(None: the app or a bridge message started this turn, not the user.)");
  return {
    title: `Automatic review of a turn of ${chat}${turnId ? ` (turn ${turnId})` : ""}, sent by the bridge: auto mode reviews every turn.`,
    request: [heading, `User's message:\n${asked}`, `Agent's final message:\n${lastMessage?.trim() || "(no text)"}`].filter(Boolean).join("\n\n"),
  };
}

// the tracked paths, or with none the turn's own folder
const turnPaths = (tracked, folder) => (Object.keys(tracked).length ? Object.keys(tracked) : folder ? [path.resolve(folder)] : []);

// One request, whoever asks: the request, the reviewer's role, the earlier
// answer of a round, the turn's own changes (auto mode's review of a turn),
// then where the changes are. It has to fit one message: pasted diffs go
// first, then the lists of new files; scope lines, commands, roles and the earlier
// answer are never cut. If it still doesn't fit, it is refused.
// Removes a request's patch files; one that can't be removed now (in use, on
// Windows) is left to the broker's sweep (see dropPatches), so a cleanup
// never hides why the request wasn't sent
export function removePatches(dir) {
  try {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // left to the sweep
  }
}

function buildRequest({ title, request, previous, each, plan, auto, roles = [], turn, list, focus = [], includeDiff, intro, tooBig, patchDir, patchOptional, omitApproved }) {
  // pasted diffs share the room a message has
  const diffRoom = Math.floor(MAX_DIFF / Math.max(1, list.length));
  // (a request refused takes its patch files with it)
  const refused = (error) => {
    removePatches(patchDir);
    return { error };
  };
  let described;
  try {
    described = list.map((p, i) => describePath(p, { auto, includeDiff, diffRoom, omitApproved, patchOptional, patch: patchDir && path.join(patchDir, `${i + 1}-${path.basename(p) || "changes"}.patch`) }));
  } catch (e) {
    if (!patchDir || patchOptional) throw e;
    return refused(`Nothing was sent: the complete changes couldn't be written for the reviewer that has no shell (${errText(e).trim().slice(0, 300)}). A part of them isn't sent in their place.`);
  }
  const sections = described.map((d) => d.section).filter(Boolean);
  const reqPaths = described.map((d) => d.reqPath).filter(Boolean);
  const compose = (previous, { diffs, lists, patches = true }) =>
    [title, request, REVIEWER_ROLE, ...roles, earlier(previous), plan && PLAN_GUIDE, auto && AUTO_REVIEWER, turn?.(patches), whereText(sections, { focus, lists, diffs, patches, intro })]
      .filter(Boolean)
      .join("\n\n");
  // the first layout that fits; with several reviewers, the first that fits
  // all of them, so each is shown the same
  const layouts = [{ diffs: true, lists: true }, { diffs: false, lists: true }, { diffs: false, lists: false }, ...(patchOptional ? [{ diffs: false, lists: false, patches: false }] : [])];
  const all = each ?? [previous];
  const texts = layouts.map((l) => all.map((p) => compose(p, l))).find((ts) => ts.every((t) => t.length <= REQUEST_ROOM));
  if (!texts) return refused(tooBig(list.length));
  return each ? { texts, reqPaths } : { text: texts[0], reqPaths };
}

// A turn's own changes, from its start to its end: what changed, and the
// commands that show it. Untracked files are kept by name only.
function turnChanges({ summary, commands, patch, gone }, patches) {
  if (summary == null)
    return `This turn's own changes: not available (${gone ? "its snapshots couldn't be read (git may have pruned them, or git failed)" : "no snapshot of its start or its end"}). Any paths shown below cover changes since their last approval.`;
  if (!summary) return "This turn's own changes: none.";
  return (
    "This turn's own changes, from its start to its end (review these first; an approval covers everything under \"Where the changes are\"):\n" +
    "```text\n" +
    summary +
    "\n```\n" +
    "Show them (untracked files, and before a repository's first commit its staged files, aren't in it: read them directly, as they are now, not as the turn left them):\n" +
    commands +
    (patch && patches ? `\nA reviewer that can't run git reads the same changes, whole, in this file: ${patch}` : "") +
    "\n" +
    "If the command fails, say so in your answer and don't approve what you couldn't read."
  );
}

// Where the reviewer finds the changes: per path, its scope, new files and
// command (and pasted diff, if asked for)
function whereText(sections, { focus = [], lists, diffs, patches, intro }) {
  if (!sections.length) return null;
  return (
    "Where the changes are: read them yourself with the commands below, from these paths only. Run each command whole. " +
    "Don't open secret files (.env*, keys, certificates, credentials); they're left out on purpose. " +
    `${intro}\n\n` +
    (focus.length ? `Focus on ${focus.join(", ")}. Approval also covers the rest of the folder's changes.\n\n` : "") +
    (lists ? "" : "(The lists of new files are left out to fit one message.)\n\n") +
    (sections.some((x) => x.command)
      ? `Check the current new files too, even if none are listed: before each diff below, run it with diff, its options and the commit replaced by ${REVIEW_STATUS} (same git -C folder, everything from -- on). Read any new file the diff doesn't show directly.\n\n`
      : "") +
    sections.map((x) => [x.head, lists && x.list, x.how, x.command, patches && x.patch, diffs && x.diff].filter(Boolean).join("\n")).join("\n\n")
  );
}

// The paths a review looks at: those named, else this chat's folder (none
// for a plan). In auto mode a path inside a tracked folder is reviewed as that
// folder, so an approval never leaves the folder's other changes unaccounted
// for: the reviewer sees all of them, and the named path stays the focus.
export function reviewPaths({ paths, plan, folder, auto, scope }) {
  let list = paths?.length ? paths : plan || !folder ? [] : [folder];
  const focus = [];
  if (auto) {
    const tracked = scope ?? Object.keys(auto.paths ?? {});
    list = list.map((p) => {
      const abs = path.resolve(p);
      if (scope?.includes(abs)) return abs;
      const parents = tracked.filter((t) => abs !== t && abs.startsWith(t + path.sep));
      const root = scope ? parents.find((t) => sameWorktree(t, abs)) : parents[0];
      if (root) focus.push(abs);
      return root ?? abs;
    });
    list = [...new Set(list)];
  }
  return { list, focus };
}

function sameWorktree(a, b) {
  try {
    return pathInfo(a).top === pathInfo(b).top;
  } catch {
    return false;
  }
}

export function writePatch(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

// One path's part of the request, and in auto mode what its approval would
// cover: its content now and its commit
// (`afterRead`: tests only, runs between reading the path and its last fingerprint)
// (`patch`: the file this path's complete changes are written to; throws if
// they can't be, unless `patchOptional`)
export function describePath(p, { auto, includeDiff, diffRoom, afterRead, patch, patchOptional, omitApproved }) {
  const must = patch && !patchOptional;
  let info;
  try {
    // (for a reviewer with no shell, a path that can't be told is no path to send)
    info = pathInfo(p, { strict: !!must });
  } catch (e) {
    if (must) throw e;
    info = { path: p, exists: false, git: false };
  }
  // its content before and after what the reviewer is shown is read: a save
  // in between leaves it unverified, so an approval of it approves nothing
  const fp0 = auto ? (fingerprint(info.path, { fresh: true }).hash ?? null) : null;
  const known = auto?.paths?.[info.path];
  if (omitApproved && info.exists && fp0 && fp0 === known?.approved) return {};
  const covers = (head) => {
    if (!auto) return false;
    afterRead?.();
    const fp = fingerprint(info.path, { fresh: true }).hash ?? null;
    return { path: info.path, fp: fp && fp === fp0 ? fp : null, head };
  };
  if (!info.git)
    return {
      section: {
        head:
          `${info.path} (${info.exists ? "not in a git repository" : "not found"}): read the files you need directly. ` +
          "There is no history here, so what changed is only as the request describes it: you can check the current content, not the earlier one.",
      },
      reqPath: covers(null),
    };
  let base = info.head;
  let scope = "uncommitted changes against HEAD";
  if (known?.base && known.base !== info.head) {
    const from = omitApproved && !known.approved ? "the starting commit for this work" : "the commit approved last time";
    if (usableBase(info, known.base)) {
      base = known.base;
      scope = `everything since ${known.base.slice(0, 12)}, ${from} (later commits included)`;
    } else scope += `; ${from} (${known.base.slice(0, 12)}) isn't on this branch's history any more, so earlier commits aren't covered`;
  }
  if (auto && !known) scope += "; this path is new to this work: commits made here before now are covered only if the request names them";
  let summary;
  try {
    summary = reviewSummary(info, base);
  } catch (e) {
    if (must) throw e; // a reviewer with no shell couldn't read them either
    // still named, unverified, so an approval of it approves nothing
    return { section: { head: `${info.path}: git couldn't list the changes here; read the files the request names directly.` }, reqPath: auto && { path: info.path, fp: null, head: info.head } };
  }
  if (patch) {
    try {
      writePatch(patch, fullChanges(info, base, summary.spec));
    } catch (e) {
      if (must) throw e;
      patch = null;
    }
  }
  return {
    section: {
      head: `${info.path} (git: ${scope})`,
      list: summary.newFiles && "```text\n" + summary.newFiles + "\n```",
      how: "Show the changes:",
      command: commandBlocks((sh) => pathCommand(info, base, sh, summary.spec)),
      patch: patch && `A reviewer that can't run git reads the same changes, whole, in this file (every changed or new file at its top, then the patch): ${patch}`,
      diff: includeDiff && "The changes as text:\n```diff\n" + pathDiff(info, base, diffRoom, summary.spec) + "\n```",
    },
    reqPath: covers(info.head),
  };
}

// A round carries the reviewer's last real answer in this review, since its
// chat may have been compacted since
export const EARLIER_ROOM = 3_000;
export function earlier(previous) {
  if (!previous) return null;
  const cut = (text, room) =>
    text.length > room ? `${text.slice(0, room)}\n… (cut here: the rest isn't shown. Don't assume points you can't see were resolved; ask the requester if you need them.)` : text;
  const own = previous.none
    ? "No earlier answer in this review."
    : previous.missing
      ? "The bridge no longer keeps the earlier answers in this review; if you can't see them, say so."
      : `Your answer to the previous round (${previous.linkId}):\n${cut(previous.text, EARLIER_ROOM)}`;
  // a review with several reviewers: what the others said last round
  const others = previous.others?.length
    ? "The other reviewers' answers to the previous round (the requester got all of them; say where you agree or disagree, but judge the work yourself):\n\n" +
      previous.others.map((o) => `${o.who}:\n${cut(o.text, Math.floor(EARLIER_ROOM / 2))}`).join("\n\n")
    : null;
  return [own, others].filter(Boolean).join("\n\n");
}
