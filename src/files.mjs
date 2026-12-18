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
