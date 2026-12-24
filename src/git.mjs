// What changed in the working tree during a turn, for review requests.
// Read-only for the user's repository: `git stash create` writes commit
// objects for the current tree, and runs on a copy of the index (it would
// refresh and lock the real one), so no ref, index or work tree file is
// touched. Paths that tend to hold secrets never leave the machine, neither
// content nor name (the diff goes to the other vendor's chat).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { dataDir, foundAbove } from "./platform.mjs";
import { shellArg, shellCommand } from "./shell.mjs";
import { errText, testNumber } from "./common.mjs";
import { absent, readJson } from "./files.mjs";

// file names, and directories whose whole content is excluded
const SECRET_FILES = [".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.keystore", "*.jks", "id_rsa*", "id_ed25519*", "id_ecdsa*", "*secret*", "*credential*", ".netrc", ".npmrc", ".pypirc"];
const SECRET_DIRS = ["secrets", "*secret*", "*credential*", ".ssh", ".aws", ".gnupg", ".azure", ".kube"];
export const EXCLUDES = [...SECRET_FILES.map((p) => `:(glob,exclude)**/${p}`), ...SECRET_DIRS.map((d) => `:(glob,exclude)**/${d}/**`)];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_LIST = 50;

// A time budget for what a hook with a time limit reads: each git call gets
// at most what's left of it (and at most 3 s), and a path's files are hashed
// only while some is left. Out of time, it throws, and what was being read is
// unknown. (A single large file's read can't be cut midway.)
let budgetEnd = Infinity;
export function withinBudget(end, fn) {
  const prev = budgetEnd;
  budgetEnd = end;
  try {
    return fn();
  } finally {
    budgetEnd = prev;
  }
}
const outOfTime = () => {
  if (Date.now() >= budgetEnd) throw new Error("out of time");
};
// (tests: AGENT_REVIEW_BRIDGE_TEST_GIT_DELAY makes each git call that slow)
const SLEEP = new Int32Array(new SharedArrayBuffer(4));
function slowGit() {
  const ms = testNumber("GIT_DELAY", 0);
  if (ms) Atomics.wait(SLEEP, 0, 0, Math.max(0, Math.min(ms, budgetEnd - Date.now())));
}

function git(cwd, args, input, { env, ownIndex = false } = {}) {
  outOfTime();
  slowGit();
  outOfTime();
  // --no-optional-locks: status and diff don't refresh (write) the index;
  // left out only for a command run on the bridge's own copy of it
  return execFileSync("git", [...(ownIndex ? [] : ["--no-optional-locks"]), "-C", cwd, "-c", "core.quotepath=off", ...args], {
    encoding: "utf8",
    input,
    timeout: Math.max(1, Math.min(3000, budgetEnd - Date.now())),
    maxBuffer: 16 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    windowsHide: true,
    ...(env && { env: { ...process.env, ...env } }),
  });
}

// `git stash create` refreshes the index it reads (writes a stat-dirty one
// back) under its lock, and fails (exit 1, nothing said) when a file's stat
// changed but not its content: run on a copy (the work tree's own, linked
// worktrees included), refreshed first, so .git/index is never written,
// another git holding its lock doesn't stop it, and a touched file is no
// change. A split index's shared part is still read from the git dir; the
// copy is written whole. No index file: no snapshot, not a guess.
function stashCreate(cwd) {
  const index = path.resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]).trim());
  const dir = path.join(dataDir(), "tmp");
  fs.mkdirSync(dir, { recursive: true });
  // copies a hook left when its time limit killed it (no finally runs then)
  // don't pile up: those made over ten minutes ago go. When one was made is
  // in its name (and in the names of what git writes beside it): its file
  // time is the index's own, which can be hours old for a copy in use now.
  // An older version's copies (no time in the name) go by their status
  // change time, which the copy's own time setting moved to when it was made.
  // One that can't be removed (in use) stays; the snapshot goes on.
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith("index-")) continue;
    try {
      const made = Number(/^index-\d+-(\d{13})-/.exec(f)?.[1]) || (/^index-\d+-[0-9a-f]{8}(\.|$)/.test(f) ? fs.statSync(path.join(dir, f)).ctimeMs : 0);
      if (made && Date.now() - made > 10 * 60_000) fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      // gone meanwhile, or in use
    }
  }
  const copy = path.join(dir, `index-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`);
  const own = { env: { GIT_INDEX_FILE: copy }, ownIndex: true };
  try {
    fs.copyFileSync(index, copy);
    // the copy keeps the index's own time: git tells a file changed within
    // the same second as the index was written ("racily clean") by it
    const st = fs.statSync(index);
    fs.utimesSync(copy, st.atime, st.mtime);
    git(cwd, ["-c", "core.splitIndex=false", "update-index", "-q", "--refresh"], undefined, own);
    return git(cwd, ["-c", "core.splitIndex=false", "stash", "create"], undefined, own).trim();
  } finally {
    // the copy, its lock, and what git writes beside it (stash create's own
    // temporary index, left if a time limit killed git)
    const name = path.basename(copy);
    for (const f of fs.readdirSync(dir)) if (f.startsWith(name)) fs.rmSync(path.join(dir, f), { force: true });
  }
}

function inWorkTree(cwd) {
  try {
    return git(cwd, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

// is there a .git (folder, or a worktree's file) in this folder or above it
const gitAbove = (dir) => !!foundAbove(dir, [".git"]);

function headOrEmpty(cwd) {
  try {
    return git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).trim() || EMPTY_TREE;
  } catch {
    return EMPTY_TREE; // repo without commits
  }
}

// A linked worktree can live inside another worktree, as Claude's do. Git
// lists the nested checkout as an untracked directory in its parent.
function gitPathspec(top, spec) {
  let fields;
  try {
    fields = git(top, ["worktree", "list", "--porcelain", "-z"]).split("\0");
  } catch (err) {
    if (err.status !== 129) throw err;
    fields = git(top, ["worktree", "list", "--porcelain"]).split(/\r?\n/);
  }
  const nested = [];
  for (const field of fields) {
    if (!field.startsWith("worktree ")) continue;
    const checkout = field.slice("worktree ".length);
    if (!path.isAbsolute(checkout)) continue;
    const relative = path.relative(top, checkout);
    if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) continue;
    nested.push(`:(top,exclude,literal)${relative.split(path.sep).join("/")}`);
  }
  return [spec, ...EXCLUDES, ...nested];
}

const snapshotPathspec = (cwd) => gitPathspec(git(cwd, ["rev-parse", "--show-toplevel"]).trimEnd(), ".");
const untracked = (cwd, spec) => git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ...spec]).split("\n").filter(Boolean);

// content hashes, so edits to files that were already untracked show up
function hashes(cwd, files) {
  if (!files.length) return {};
  const out = git(cwd, ["hash-object", "--stdin-paths"], files.join("\n") + "\n").trim().split("\n");
  return Object.fromEntries(files.map((f, i) => [f, out[i]]));
}

// Resolve subdirectories to their own worktree root, never to the common Git directory.
function worktreeRoot(cwd) {
  const absolute = path.resolve(cwd);
  try {
    let top;
    try {
      top = git(absolute, ["rev-parse", "--show-toplevel"]).trimEnd();
    } catch {
      // Retain the checkout boundary when Git reaches the hook's time budget.
      const gitEntry = foundAbove(absolute, [".git"]);
      if (!gitEntry) return absolute;
      top = path.dirname(gitEntry);
    }
    const root = fs.realpathSync.native(top);
    // Keep the path spelling the session used (e.g. macOS /var), so an
    // approval already recorded under that spelling still applies.
    const relative = path.relative(root, fs.realpathSync.native(absolute));
    const reportedRoot = path.resolve(absolute, ...relative.split(path.sep).filter(Boolean).map(() => ".."));
    return fs.realpathSync.native(reportedRoot) === root ? reportedRoot : root;
  } catch {
    return absolute;
  }
}

// Keep the starting folder within its checkout, even after a shell cd.
export function checkoutFolders(origin, cwd, previous = origin) {
  if (origin === cwd) return { folder: origin, visited: origin };
  const root = worktreeRoot(cwd);
  const start = worktreeRoot(origin);
  if (root === start) return { folder: origin, visited: origin };
  try {
    const common = (folder) => fs.realpathSync.native(path.resolve(folder, git(folder, ["rev-parse", "--git-common-dir"]).trimEnd()));
    if (common(root) === common(start)) {
      const folder = path.resolve(root, path.relative(start, origin));
      return { folder, visited: folder };
    }
  } catch {
    // A directory without a checkout cannot add Git changes. Otherwise keep
    // the project scope and retry an unknown Git relationship on the next hook.
    try {
      if (!gitAbove(root)) return { folder: previous };
      if (!gitAbove(start)) return { folder: previous, visited: root, outside: true };
    } catch {
      // A directory we cannot inspect is unknown too.
    }
    return { folder: previous, unresolved: true };
  }
  return { folder: previous, visited: root, outside: true };
}

// Snapshot of the work tree (a turn's start or end), or null when cwd isn't
// a git work tree or git can't take one: a git failure (a merge with
// conflicts, a timeout) is no snapshot, never a guess
export function baseline(cwd) {
  if (!inWorkTree(cwd)) return null;
  try {
    const head = commitOf(cwd);
    // a commit of the tracked changes, empty when there are none (HEAD is
    // the snapshot then); before the first commit there's nothing to stash
    const ref = head === EMPTY_TREE ? head : stashCreate(cwd) || head;
    const spec = snapshotPathspec(cwd);
    const files = untracked(cwd, spec).slice(0, 500);
    // before the first commit, the staged files too (by their content now),
    // or a turn that only staged a file would show no change
    const staged = head === EMPTY_TREE ? cached(cwd, spec).filter((f) => fs.existsSync(path.join(cwd, f))).slice(0, 500) : [];
    return { cwd, head, ref, untracked: hashes(cwd, files), ...(staged.length && { staged: hashes(cwd, staged) }) };
  } catch {
    return null;
  }
}

const cached = (cwd, spec) => git(cwd, ["ls-files", "--cached", "--", ...spec]).split("\n").filter(Boolean);

// HEAD's commit, or the empty tree before the first commit (git says HEAD
// doesn't resolve: exit 1); throws when git can't tell
function commitOf(cwd) {
  try {
    return git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]).trim();
  } catch (e) {
    if (e.status === 1) return EMPTY_TREE;
    throw e;
  }
}

const capList = (title, items) =>
  items.length ? `${title}:\n${items.slice(0, MAX_LIST).join("\n")}${items.length > MAX_LIST ? `\n… ${items.length - MAX_LIST} more` : ""}` : null;

// A turn's own changes between two snapshots (baseline() at its start and at
// its end), as a summary: the stat (a long one cut to its first lines plus the
// summary line) and the untracked files that are new or edited, compared by
// the hashes each snapshot kept. The command below shows the changes
// themselves. "" when nothing changed; null when a snapshot is missing or
// can't be read (git may have pruned it).
export function snapshotSummary(cwd, base, snap) {
  if (!base?.ref || !snap?.ref || !inWorkTree(cwd)) return null;
  try {
    // files compared by the hashes each snapshot kept: new, and edited
    const changes = (key) => {
      const before = base[key] ?? {};
      const after = snap[key] ?? {};
      return [
        Object.keys(after).filter((f) => !(f in before)),
        Object.keys(after).filter((f) => f in before && after[f] !== before[f]),
        Object.keys(before).filter((f) => !(f in after)),
      ];
    };
    const [added, edited, removed] = changes("untracked");
    const [newStaged, editedStaged, removedStaged] = changes("staged");
    const statLines = git(cwd, ["diff", "--stat", base.ref, snap.ref, "--", ...snapshotPathspec(cwd)]).trimEnd().split("\n").filter(Boolean);
    const stat = statLines.length > MAX_LIST + 1 ? [...statLines.slice(0, MAX_LIST), `… ${statLines.length - MAX_LIST - 1} more files`, statLines.at(-1)] : statLines;
    // the repository's first commit came in this turn: its diff is that whole
    // commit, files staged in earlier turns included
    const first = base.ref === EMPTY_TREE && snap.ref !== EMPTY_TREE;
    return [
      stat.join("\n"),
      first && "This turn made the repository's first commit: the command shows that whole commit, including what was staged before the turn.",
      first && capList("Staged before this turn (so in that commit too)", Object.keys(base.staged ?? {})),
      capList("New untracked files", added),
      capList("Edited untracked files (content not tracked by git)", edited),
      capList("New staged files (no commit yet)", newStaged),
      capList("Edited staged files (no commit yet)", editedStaged),
      capList("Files no longer untracked", removed),
      !first && capList("Files no longer staged (no commit yet)", removedStaged),
    ]
      .filter(Boolean)
      .join("\n\n");
  } catch {
    return null;
  }
}

// ------------------------------------------------- commands for the reviewer
// The reviewer runs the commands a request gives in its own shell. On
// Windows that is Git Bash for Claude Code and PowerShell for ChatGPT, and
// the request doesn't know which app will answer (a join code's reviewer):
// every command is given for both. Elsewhere, one POSIX shell.
export const REVIEW_SHELLS = process.platform === "win32" ? ["posix", "powershell"] : ["posix"];

export { shellArg };

// The command that shows a turn's own changes between its two snapshots
// (secret paths left out)
export function snapshotCommand(cwd, base, snap, shell = "posix") {
  const excludes = snapshotPathspec(cwd).slice(1);
  return shellCommand(["git", "-C", { q: cwd }, ...DIFF, base.ref, snap.ref, "--", ".", ...excludes.map((q) => ({ q }))], shell);
}

// The same changes as a patch, whole
export const snapshotChanges = (cwd, base, snap) => git(cwd, [...DIFF, base.ref, snap.ref, "--", ".", ...snapshotPathspec(cwd).slice(1)]);

// ------------------------------------------------------- paths for review
// A path named for review: a folder or a single file, in a git work tree or
// not. `root` is what is read: the path itself, or for a link to a folder,
// that folder (links inside it stay links). For git: the work tree's top, the
// path relative to it (pathspec) and the HEAD commit.
// (`strict`: what can't be told isn't taken for an answer: a path that isn't
// there, or a folder git can't read inside a repository, throws instead of
// being reported as missing or outside git)
export function pathInfo(p, { strict = false } = {}) {
  const abs = path.resolve(p);
  let st = null;
  let root = abs;
  try {
    st = fs.lstatSync(abs);
    if (st.isSymbolicLink() && isFolder(abs)) {
      root = fs.realpathSync(abs);
      st = fs.lstatSync(root);
    }
  } catch (e) {
    // deleted or never there; no access is an error, not an absence
    if (!absent(e)) throw new Error(`can't read ${abs} (${e.code ?? e.message})`);
  }
  const dir = st?.isDirectory() ? root : path.dirname(abs);
  if (!fs.existsSync(dir)) {
    if (strict) throw new Error(`${abs} isn't there`);
    return { path: abs, root, exists: false, git: false };
  }
  if (!inWorkTree(dir)) {
    // (git failed, or ran out of time, where a repository is: not "no git")
    if (strict && gitAbove(dir)) throw new Error(`git couldn't read the repository ${abs} is in`);
    // (inside git, a missing file is a deletion the patch shows)
    if (strict && !st) throw new Error(`${abs} isn't there`);
    return { path: abs, root, exists: !!st, git: false, dir };
  }
  const top = git(dir, ["rev-parse", "--show-toplevel"]).trim();
  // git reports the real path (macOS: /var is /private/var): compare like
  // with like. The native call also expands Windows short names (RUNNER~1),
  // which the JavaScript one leaves as they are.
  // Resolve the whole ordinary path: a file's own name can be short too.
  // Keep file symlinks as entries (including broken ones), not their targets;
  // a missing file still uses its name under the real parent directory.
  const real = st && !st.isSymbolicLink() ? fs.realpathSync.native(root) : path.join(fs.realpathSync.native(dir), path.basename(abs));
  const spec = path.relative(fs.realpathSync.native(top), real).split(path.sep).join("/") || ".";
  const head = headOrEmpty(top);
  return { path: abs, root, exists: !!st, git: true, dir, top, spec, head };
}

// a broken link is not a folder; no access to the target is an error
function isFolder(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR" || e.code === "ELOOP") return false;
    throw e;
  }
}

// Is `ref` still a usable starting point for HEAD: present, and on HEAD's
// history (a switched branch or rewritten history makes it misleading)
export function usableBase(info, ref) {
  if (!ref || ref === info.head) return !!ref;
  try {
    git(info.top, ["merge-base", "--is-ancestor", ref, info.head]);
    return true;
  } catch {
    return false;
  }
}

// What a reviewer needs under one git path: its new files, named when the
// request is made (staging can change before the reviewer runs the diff,
// without changing the content an approval covers), and the diff command.
export function reviewSummary(info, base) {
  const spec = gitPathspec(info.top, info.spec);
  // against the review's own base (files committed since it count) and the
  // work tree (intent-to-add too); untracked first, so many added files can't
  // push them past the cut; --no-renames, so a file moved in counts as new
  const added = git(info.top, ["diff", "--name-only", "--no-renames", "--diff-filter=A", base, "--", ...spec]).split("\n").filter(Boolean);
  const newFiles = capList("New files", [...new Set([...untracked(info.top, spec), ...added])]);
  return { newFiles, spec, command: diffCommand(info.top, [base], spec) };
}

// every changed or new file under one git path (secret paths left out)
// (porcelain: the short format with no color, whatever color.status says)
const STATUS = ["status", "--porcelain=v1", "--untracked-files=all"];
export const REVIEW_STATUS = STATUS.join(" ");
const statusOf = (info, spec) => git(info.top, [...STATUS, "--", ...spec]);
const DIFF = ["diff", "--no-ext-diff", "--no-textconv"];
// the changes under one git path as a patch, whole (secret paths left out)
const patchOf = (info, base, spec) => git(info.top, [...DIFF, base, "--", ...spec]);

// The complete changes under one git path, uncut, for a reviewer that can't
// run git: every changed or new file, then the patch. Throws when git can't
// give them (none is better than a part taken for the whole).
export function fullChanges(info, base, spec = gitPathspec(info.top, info.spec)) {
  return (
    `# Changed and new files under ${info.path} (git ${REVIEW_STATUS}). Untracked files, marked ??, aren't in the patch: read them directly.\n${statusOf(info, spec).trimEnd() || "(none)"}\n\n` +
    `# The patch: ${diffCommand(info.top, [base], spec)}\n${patchOf(info, base, spec)}`
  );
}

// The command that shows the changes under one git path, for that shell
export function pathCommand(info, base, shell = "posix", spec = gitPathspec(info.top, info.spec)) {
  return diffCommand(info.top, [base], spec, shell);
}

function diffCommand(cwd, refs, spec, shell = "posix") {
  return shellCommand(["git", "-C", { q: cwd }, ...DIFF, ...refs, "--", ...spec.map((q) => ({ q }))], shell);
}

// The changes under one git path as text, for a reviewer that can't read
// the folder itself (secret paths left out, capped)
export function pathDiff(info, base, maxChars, spec = gitPathspec(info.top, info.spec)) {
  const patch = patchOf(info, base, spec);
  return patch.length > maxChars ? patch.slice(0, maxChars) + "\n… (diff truncated)" : patch;
}

// One hash for the content under a path: every file present (tracked or
// untracked, not ignored, secret paths left out) with its kind, executable
// bit and content. Committing doesn't change it, nor does committing a
// delete; editing, adding or deleting a file does. git only lists the files
// (ls-files reads the index, writes nothing, runs no filters); each file is
// read and hashed here the way git hashes a blob, so neither filters nor
// index flags like assume-unchanged can hide a change. A small cache of file
// stats per path keeps repeated checks cheap.
// Returns { hash }, or { error } when part of it can't be read.
// `fresh` reads every file again (for what a review request records); the
// end-of-turn check may use the cache.
export function fingerprint(p, { fresh = false } = {}) {
  try {
    const info = pathInfo(p);
    const files = info.git ? gitFiles(info) : plainFiles(info);
    return { hash: hashFiles(info.path, files, fresh) };
  } catch (e) {
    return { error: errText(e) };
  }
}

const MAX_PLAIN_FILES = 5000;

// the same secret patterns, for folders outside git
const globRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
const SECRET_FILE_RE = SECRET_FILES.map(globRe);
const SECRET_DIR_RE = SECRET_DIRS.map(globRe);
export function isSecretPath(rel) {
  const parts = rel.split(/[\\/]/);
  return SECRET_FILE_RE.some((r) => r.test(parts.at(-1))) || parts.slice(0, -1).some((d) => SECRET_DIR_RE.some((r) => r.test(d)));
}

// [relative name, absolute path] of every file under a git path
function gitFiles(info) {
  return git(info.top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate", "--", ...gitPathspec(info.top, info.spec)])
    .split("\0")
    .filter(Boolean)
    .map((f) => [f, path.join(info.top, f)]);
}

function plainFiles(info) {
  if (!info.exists) return [];
  if (!fs.lstatSync(info.root).isDirectory()) return isSecretPath(path.basename(info.path)) ? [] : [[path.basename(info.path), info.path]];
  const out = [];
  const walk = (dir) => {
    outOfTime(); // (many folders take time too)
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(info.root, full);
      if (isSecretPath(rel)) continue;
      if (e.isDirectory()) walk(full);
      else out.push([rel, full]);
      if (out.length > MAX_PLAIN_FILES) throw new Error(`more than ${MAX_PLAIN_FILES} files under ${info.path}`);
    }
  };
  walk(info.root);
  return out;
}

// a blob id the way git computes it (without filters)
const blobId = (content) =>
  crypto.createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

const cacheFile = (root) => path.join(dataDir(), "fpcache", `${crypto.createHash("sha1").update(root).digest("hex")}.json`);

function hashFiles(root, files, fresh) {
  const cache = fresh ? {} : readJson(cacheFile(root), {});
  const next = {};
  const lines = [];
  const keep = (entries) => {
    try {
      const f = cacheFile(root);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(`${f}.${process.pid}.tmp`, JSON.stringify(entries));
      fs.renameSync(`${f}.${process.pid}.tmp`, f);
    } catch {
      // the cache is only a speed-up
    }
  };
  for (const [rel, full] of files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // out of time: what was hashed so far is kept, so the next check of a
    // big folder goes further (its result is still unknown now)
    if (budgetEnd !== Infinity && Date.now() >= budgetEnd) {
      keep({ ...cache, ...next });
      outOfTime();
    }
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (e) {
      // deleted: absent, the same as after the delete is committed; any other
      // error (no access) means the check can't be made
      if (absent(e)) continue;
      throw new Error(`can't read ${full} (${e.code ?? e.message})`);
    }
    // ctime changes with any content or metadata change and can't be set
    // back, unlike mtime
    const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.mode}`;
    let entry = cache[rel]?.[0] === stamp ? cache[rel][1] : null;
    if (!entry) {
      if (st.isSymbolicLink()) entry = `link:${blobId(Buffer.from(fs.readlinkSync(full)))}`;
      else if (st.isDirectory()) entry = "dir"; // a nested repository
      else {
        try {
          entry = `${st.mode & 0o111 ? "x" : "f"}:${blobId(fs.readFileSync(full))}`;
        } catch (e) {
          throw new Error(`can't read ${full} (${e.code ?? e.message})`);
        }
      }
    }
    next[rel] = [stamp, entry];
    lines.push(`${rel}\0${entry}`);
  }
  keep(next);
  return crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
}
