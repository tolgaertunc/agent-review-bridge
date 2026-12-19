// File helpers the other modules share. It imports only node: modules, so any
// of them can import it.

import fs from "node:fs";

// What a JSON file holds, or `fallback` when it can't be read or parsed. A
// valid null, false, 0 or "" comes back as it is.
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// Does a file error say the path isn't there? (No access, or anything else,
// says nothing about that.)
export const absent = (e) => e.code === "ENOENT" || e.code === "ENOTDIR";

// What a folder holds: names, or entries with { withFileTypes: true }. None
// when it's missing or can't be listed (gone meanwhile, no access).
export function listed(dir, options) {
  try {
    return fs.readdirSync(dir, options);
  } catch {
    return [];
  }
}
