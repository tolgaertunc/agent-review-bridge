# Changelog

There are no tagged releases yet; the history below is by pull request on `main`.

## Unreleased

- Shorter review requests list the new files since the review's base (committed, staged or untracked) and explain how to check for new files when reviewing. A first-round retry after another reviewer asked for changes gets the group's later-round rules and that reviewer's last real findings, even if its latest attempt failed too.
- The README is rewritten for first-time users; the tools, internals and detailed limits move to [docs/reference.md](docs/reference.md).
- Gemini can review, for either app, alone or as one of several reviewers. The bridge runs it through Google's Antigravity CLI (`agy`), read-only, with web search on by default (`geminiWebSearch`).
- Gemini chats in the Antigravity App: as reviewers (one the bridge makes, told to review read-only, or an open one by its id), and as working chats that ask ChatGPT or Claude for reviews, once or in auto mode. Set up with `node scripts/install.mjs --antigravity`.
- Review loops end sooner. Reviewers block only on must-fix items (concrete harm or an unmet requirement if approved as it is) and put real problems not worth another round in a new `should_fix` list, which doesn't block approval. A later round checks the fixes rather than starting over. After the third "changes requested" in a row the agent asks the user instead of another round (in every-turn auto mode, turns aren't reviewed until the user writes), and the emergency cap drops from 20 rounds to 6.
- A review's next round asked without `paths` reviews the paths the earlier round named, not the chat's own folder.
- A cleanup command (`/agent-review-bridge-cleanup`, a skill in ChatGPT) deletes the chats the bridge made, after showing them and only on the user's answer: ChatGPT threads, the headless Gemini reviewer's conversations and Gemini chats in the Antigravity App. Chats the user brought in, renamed or forked are never touched, nor any in use.
- A chat waiting for your approval is told with the warning alone on the first line of the agent's reply, starting with ❗❗❗.
- Every approval wait is told, not only the first in a review request: a reviewer that asks again in the same request no longer waits unnoticed.
- The installer writes the bridge's `config.json` with the default settings when there is none, so a first install shows what can be set and where. A file that is there is never changed, and uninstalling keeps it. [docs/configuration.md](docs/configuration.md) lists every setting and its values.
- `doctor` shows every setting in `config.json`, and warns about a value a setting doesn't take, naming the ones it does. Until now it said nothing, and the default was used.
- Two settings for the ChatGPT chats the bridge makes: `codexSandbox` (`read-only` by default, `workspace-write` or `danger-full-access`) and `codexApprovals` (`user` by default, or `auto`: ChatGPT's own approval reviewer answers their requests). They are set when a chat is made and again before each message to it (in a session of their own, so the session that queues the message never has the chat loaded), since a chat's sandbox was seen to change later. While another process, usually ChatGPT Desktop, has the chat open they can't be set again (no other process can load it); the message goes all the same, and whoever waits is told once that the chat's permissions aren't known. If they can't be set otherwise, the message isn't sent with whatever the chat had: it waits, is tried again every few minutes until six hours from its first hold, and whoever waits is told (a chat ChatGPT says doesn't exist ends it at once). A chat of the user's keeps its own settings. A chat the bridge made gets one message at a time, with the settings as they are when its turn comes. A send whose queueing had no answer is looked up in the chat and never sent again on a guess: no trace of it leaves it unconfirmed until the chat shows it, or its deadline. Protocol 39: an older broker steps down, so the check before each message is in force.
- ChatGPT Desktop passes the bridge's environment variables to its server. It started the server without them, so a variable set for the bridge (its data folder, port, `codex` path) held for Claude's side only, and the two sides disagreed (a 403 from the broker, say) while `doctor` showed green. The installer now names them in the server's entry (`env_vars`, the list in [docs/configuration.md](docs/configuration.md#environment-variables)): by name, so no value is written to `config.toml`. Restart ChatGPT Desktop after changing one; on macOS an app opened from the Dock doesn't get shell variables (`launchctl setenv`). An env table in the server's entry (`[mcp_servers.agent_review_bridge.env]`) reaches the server only, not its hooks: the installer keeps one and warns about it. Inline `env = {...}` or `env.NAME = ...` lines in the server's own table stop install and uninstall before anything is changed, with the lines named. Uninstalling turns a table of your own in the server's entry into comments, since Codex refuses the file with it and no server. Quoted keys are read with their TOML escapes, as Codex reads them.
- `doctor` checks what ChatGPT Desktop's server gets. "variables configured": `config.toml` forwards each variable set in your environment (`codex mcp get --json`); one set only in the server's env table fails, since the hooks don't get it. "running server": the data folder, settings folder, port and expected variable names are checked for every verified ChatGPT Desktop server; a case it can't be sure of is a warning. For this, each bridge server writes `servers/<side>-<pid>.json` in its data folder when it starts (paths, port and the names of the variables it got; no token, no values); the next server to start removes the records of servers that have ended.
- When Claude Code skips the MCP connection check for an untrusted folder, `doctor` reports the skipped check as a warning.
- The installer makes the bridge's data folder when there is none (uninstalling leaves it). On Windows, a folder ChatGPT Desktop's processes make first can land in the Store app's private copy of AppData, where the other apps don't see it.
- Reviews on Windows work with the current apps. The bridge can start the Antigravity App's `agentapi` again, and finds Claude Desktop's new data folder. Gemini and ChatGPT reviewers, whose read-only sandbox refuses git there, get the changes as patch files too where one can be written, in every-turn reviews as well (with `antigravityApprovals` at `user`, the App refuses them too). A message too long for a Windows command line stays with the bridge, and the Gemini chat reads it from there.
- `claudeDesktopAutomation` works on Windows too (off by default there as well): from ChatGPT, the bridge can make a visible Claude Code reviewer in Claude Desktop, without a join code, and wake one it made. Sending the first message brings Claude to the front.
- On Windows, a Claude Code session that was closed or killed no longer counts as listening.
- `claude -p --resume` of a session in auto mode answers again: it waited for the bridge's listener, which runs for days. No listener starts in a one-off `claude -p`, so messages for that session wait until it is opened in another way.
- Turning on every-turn reviews no longer sends that same turn for review when the bridge can tell that nothing changed since. When it can't, as from the Codex CLI, the turn is still sent.
- Gemini Helium models can be chosen.
- Dependencies updated for security advisories: `cross-spawn` 7.1.2, `hono` 4.13.27 and `@hono/node-server` 2.1.12, all within the MCP SDK's ranges (lockfile only). The bridge's code paths don't reach them: it runs the SDK's stdio server, while `cross-spawn` serves the SDK's stdio client and `hono` its HTTP transport.
- `antigravityApprovals` in `config.json` sets what the Gemini chats the bridge makes in the Antigravity App may run without asking: `user` asks before a command leaves the App's sandbox, `auto` and `turbo` are the App's own presets. `turbo` is the default, also where `config.json` doesn't set it: no sandbox, so commands can change your files and use the network without asking. A `config.json` that says `user` keeps it, and a value the setting doesn't take counts as `user`. While the file can't be read, a process that read it before keeps what it read, and one started since uses `user`. `user` now asks whatever preset you chose for the whole App; before, it did so only where the App's config had the sandbox turned on. The requesting agent is told not to forbid tests, builds or the network unless you want that.

## 2026-11-30: several reviewers and busy Claude sessions (#27, #31)

- A review can have up to three extra reviewers, in either app. Their answers arrive together, and all must approve; subsequent rounds go to all of them. Auto mode can keep the extra reviewers for reviews at key moments, but not for every-turn reviews (#31).
- Incomplete groups recover without waiting forever. An unheard Claude group request stays open with a warning rather than failing during a possible handoff; stale warnings are withdrawn and refused receives restore their delivery marks (#31).
- A Claude chat still in a turn the bridge handed it a message in counts as busy rather than closed, for up to 30 minutes after its last bridge activity. Explicit open requests still open a known Desktop session. For reviews the agent asks for, an undelivered single-reviewer request is withdrawn after 30 minutes when the session is neither listening nor busy, and the requester is told (#27).

## 2026-11-19: every-turn auto mode replaces advisor mode (#25)

Every-turn auto mode replaces advisor mode (`bridge_link`), which reviewed every turn through a link of its own. An advisor link left from an earlier version is closed when the bridge starts, and its chat is told once. Its reviews and answers that the bridge hadn't handed over are never sent. One that already reached its chat, or may have (a send whose outcome the bridge never learned), can't be taken back: it may still be answered, and that answer is refused. Compared with advisor mode:

- You turn it on with auto mode (`every_turn`), not with `bridge_link`.
- The reviewer can be in either app, as in advisor mode: any chat that joins with a code (from Claude with `reviewer: "join"`). From Claude, an existing ChatGPT chat can also become the reviewer through its `thread_id`.
- `bridge_send` reaches the reviewer between reviews too, and the reviewer reaches the chat: auto mode pairs them for as long as it is on, though each turn's review is a link of its own.
- The bridge's own notices (a failed review, a usage limit, a reviewer waiting for your approval) come with the next prompt instead of waking the agent. Advisor mode had none of these three.
- An approval comes to the agent as one line with the next prompt, so it knows each turn's outcome. Advisor mode kept approvals silent.
- The same nits, or the same late answer, are noted again when another turn's review brings them: each turn's review is a review of its own. Advisor mode noted an identical one only once.
- The turn's diff isn't pasted: the reviewer reads it with a command, as in every other review. Advisor mode pasted it.

Also in this period: the end-of-turn check no longer resets on every prompt (#26).

## 2026-11-08: auto mode from either app, reading chats (#19, #23, #24)

- Auto mode runs from ChatGPT too, with a reviewer kept in the other app (#24).
- The waiting chat is told when a Claude or ChatGPT chat waits for a tool approval (#23).
- `bridge_read_chat` reads one of the user's chats in the other app, without a review or link (#19).

## 2026-11-06: rename to agent-review-bridge (#18, #20, #21, #22)

- `peer-bridge` is renamed `agent-review-bridge` (#21); the old Claude Desktop cleanup is dropped (#22).
- The test suite passes on Windows (#18); fixes from a multi-day job in auto mode (#20).

## 2026-11-02: auto mode (#9 to #17)

- Auto mode: the agent asks its reviewer at key moments, with an end-of-turn check (#13).
- The waiting side is told when the other side can't answer (#14); reviewers stay on track when either side compacts (#17); one path through `bridge_review` (#15); short but complete instructions each time (#16).
- A new ChatGPT thread's model is checked against the app's own list (#11); a turn's task and diff survive a prompt hook that runs again mid-turn (#12); late findings and loop approvals are kept, Claude is woken with the whole message, `reply_to` (#10).
- The README is rewritten (#9).

## 2026-10-31: first features (#1 to #8)

- Plan reviews (#5); approve or request changes, and loop until approved (#6); messages shown in ChatGPT chats, reviewer threads reused (#4).
- One rules file for every agent (#7); asking before reaching a closed app, and opening it once the user agrees (#8).
- The bundled `codex` and `claude` CLIs are found on macOS (#3); MIT license (#1); working notes moved to `docs/notes` (#2).
