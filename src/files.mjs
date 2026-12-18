// File helpers the other modules share. It imports only node: modules, so any
// of them can import it.

import fs from "node:fs";

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export const absent = (e) => e.code === "ENOENT" || e.code === "ENOTDIR";

export function listed(dir, options) {
  try {
    return fs.readdirSync(dir, options);
  } catch {
    return [];
  }
}
