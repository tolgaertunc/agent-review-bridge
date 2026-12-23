# AGENTS.md

Repo text is in English. See `docs/reference.md` and `docs/configuration.md` for architecture, tools, and settings.

- **Cross-platform (Windows & macOS).** Keep changes working on both OSes (paths, shells, quoting, file locking); check `src/platform.mjs` before adding OS-specific logic.
- **DRY without over-abstraction.** Before writing a new helper, constant, or pattern, search the codebase first (use a fast/lightweight search subagent or grep) to reuse what already exists (`src/common.mjs`, `src/files.mjs`, `src/platform.mjs`, `scripts/testkit.mjs`). Do not merge code that only looks similar when the rules or error contracts differ, and only extract a new helper when it clearly simplifies callers or prevents real drift.
- **Minimal comments.** Write as few comments as possible — only when explaining a non-obvious *why* or a hidden trap, never *what* the code already says.
