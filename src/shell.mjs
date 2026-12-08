// Commands the bridge writes out for someone to run: the reviewer (git
// commands in a review request) or the user (opening a closed CLI session).

// The shell the user types into: PowerShell on Windows, a POSIX shell elsewhere
export const USER_SHELL = process.platform === "win32" ? "powershell" : "posix";
// where a command written for it is run, as the user is told
export const USER_TERMINAL = USER_SHELL === "powershell" ? "PowerShell" : "a terminal";

// One value quoted for that shell: POSIX ('…', ' as '\'') or PowerShell
// ('…', each single quote doubled, the Unicode ones too, which PowerShell
// takes as quotes; $ and ` stay literal inside)
export function shellArg(a, shell = "posix") {
  if (shell === "powershell") return `'${String(a).replace(/['‘’‚‛]/g, (c) => c + c)}'`;
  return `'${String(a).replace(/'/g, `'\\''`)}'`;
}

// A command from fixed words (as they are) and values ({ q }: quoted). In
// PowerShell `--` is quoted too, so it reaches git as it is in any version.
export function shellCommand(parts, shell) {
  return parts.map((p) => (typeof p !== "string" ? shellArg(p.q, shell) : shell === "powershell" && p === "--" ? "'--'" : p)).join(" ");
}

// What reopens a closed CLI session (`claude --resume <id>`, `codex resume
// <id>`) in a terminal, in its own folder when that is known: a session is
// found from the folder it ran in. The folder is taken literally (PowerShell's
// cd takes [ ] and * as wildcards even in quotes: -LiteralPath), and the
// session is resumed only once the folder is entered (Windows PowerShell 5.1
// has no &&). A folder with a line break in it would break the line the
// user copies: the command then comes without it.
export function resumeCommand(resume, id, folder, shell = USER_SHELL) {
  const run = shellCommand([...resume, { q: id }], shell);
  if (!folder || /[\r\n]/.test(folder)) return run;
  return shell === "powershell" ? `${shellCommand(["Set-Location", "-LiteralPath", { q: folder }], shell)}; if ($?) { ${run} }` : `${shellCommand(["cd", "--", { q: folder }], shell)} && ${run}`;
}
