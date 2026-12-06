# CLI spike: measurements for the CLI/app setting

Measured on Windows 11 on 2026-12-06, before writing any CLI code. Nothing here has been measured on macOS yet. Every macOS cell is **not measured**.

## Setup

| | Binary | Version | Config root |
|---|---|---|---|
| Codex CLI (npm) | `%APPDATA%\npm\codex.cmd` → npm `@openai/codex` | 0.174.0 | `~/.codex` |
| Codex CLI's app-server | `~/.codex/packages/app-server-daemon/releases/0.174.0…/bin/codex.exe app-server --listen unix:// --managed-daemon`. It is started by the TUI and stops with it. | 0.174.0 | `~/.codex` |
| ChatGPT Desktop's app-server | `…\WindowsApps\OpenAI.Codex_26.1123…\app\resources\codex.exe app-server`, a private stdio app-server whose parent is ChatGPT.exe | 0.173.0-alpha.4.1 | `~/.codex` |
| Bridge's private app-server (`locateCodexCli`) | `%LOCALAPPDATA%\OpenAI\Codex\bin\5449…\codex.exe` | 0.167.0-alpha.3.2 | `~/.codex` |
| Claude Code CLI | `~/.local/bin/claude.exe`, from the official installer | 2.1.337 | `~/.claude` |
| Claude Desktop's bundled CLI | `%APPDATA%\Claude\claude-code\2.1.335\…\claude.exe` | 2.1.335 | `~/.claude` |

`CODEX_HOME` was not set. All of these share `~/.codex`.

Side finding: the bridge's private app-server binary (0.167-alpha) is older than the one ChatGPT Desktop runs (0.173-alpha). `locateCodexCli` doesn't look in the app's `WindowsApps` resources. It worked for everything below.

## Codex

Throwaway threads were used for these tests: "bridge CLI spike (test)" `01a24c27…` and "bridge CLI spike B (test)" `01a24c2c…`, both on gpt-6-luna low. Sol's reviewer thread wasn't touched. "Queued" means the bridge's own `sendToThread` path (`thread/queue/add` from a private app-server). "Wake" means `codex://threads/wake/<id>` was also opened.

| # | Situation | Result |
|---|---|---|
| 1 | CLI (TUI) has the thread open and idle. Queued, no wake. | **The CLI ran it** within about 2 s. |
| 2 | CLI has it open. Queued **with** wake. | The CLI ran it. Desktop didn't run it too: the thread has 2 turns, not 3. What the wake link did on screen in Desktop wasn't observed. |
| 3 | CLI closed. Queued, no wake. | It waits in the queue. Nobody runs it. |
| 4 | CLI reopened (`codex resume <id>`) with #3 waiting. | **The CLI ran the waiting message on start.** |
| 5 | CLI closed. Queued with wake. | **Desktop ran it.** This is today's path, and it is the wrong surface when the setting says CLI. |
| 6 | Desktop has the thread (after #5), and the CLI is then opened. | The CLI shows "🔒 This conversation is open in another app. Close it there and press R to continue here" and is read-only. |
| 7 | Desktop has the thread, CLI open read-only. Queued, no wake. | **Desktop ran it**, without a wake. Whoever holds the thread runs the queue. |
| 8 | CLI busy with a turn. A second message queued. | It ran after the first, in order. |
| 9 | CLI closed, after its daemon had run. | The daemon stops with the TUI, and the message waits, as in #3. |
| 10 | Bridge MCP in the CLI | It loads. `bridge_status` from the CLI gives `chat = openai/<threadId>`, so `_meta.threadId` is sent. |
| 11 | Bridge hooks in the CLI | Hook events were seen: Codex's log shows `hook/started` and `hook/completed` around each CLI turn. That's all the evidence so far. Which hooks ran and what they did wasn't checked, and the TUI's "1 warning" (F2) wasn't read, so this is not yet verified hook support. |
| 12 | Telling CLI from Desktop in an MCP call | **Not possible from `_meta`.** The same keys arrive from both (`threadId, sessionId, windowId, x-codex-turn-metadata…`), and no CODEX env vars reach the MCP server. Only the MCP server's parent process differs: the CLI's is the `--managed-daemon` app-server, Desktop's is the app-server whose parent is ChatGPT.exe. |
| 13 | Who holds a thread | Codex keeps an OS file lock per thread: `~/.codex/thread-writer-locks/<threadId>.lock`. The app-server protocol has no cross-process "who owns it" call; `thread/loaded/list` is per process. Testing the lock means briefly trying to take it. |

What this means for the setting:

- The bridge doesn't decide where a queued Codex message runs. **Whoever holds the thread runs it** (#1, #7). The bridge only controls the wake link. With `codex: "cli"` the bridge must never open the wake link: without it, a CLI that is open runs the message (#1) and a closed one runs it when reopened (#4). With the wake link, Desktop takes the message whenever the CLI is closed (#5).
- If Desktop holds the thread while the setting is CLI, Desktop runs the bridge's messages anyway (#7). The bridge can only warn ("this chat is open in ChatGPT Desktop; close it there"). That needs the lock check (#13) together with knowing which side holds it.
- Already-queued messages can't be re-routed: they are in Codex's shared queue (`queue_1.sqlite`) and go to whoever holds the thread. That matches the rule "not re-sent, not re-routed".

## Claude Code

Sessions were started in the Claude Desktop terminal panel or from a shell, in the project folder, with `--no-chrome`. The first interactive run shows a "Claude in Chrome" dialog and an autocompact notice, both of which wait for a key.

| # | Situation | Result |
|---|---|---|
| 1 | CLI session joins a review with a code, answers it in the same turn | Works. |
| 2 | Idle CLI session that asked for a review. The answer arrives. | **The background wake (asyncRewake) woke the idle CLI session** and it read the answer. The run: session `7c2e9a41…` asked for review L64 and ended its turn; the answer m896 (to request m895) arrived with the session idle. Its screen showed "Stop hook feedback" followed by the answer. |
| 2b | Failed attempt, not counted | Before #2, a `bridge_send` meant for a CLI test session (m891) went to auto mode's Codex Desktop reviewer instead: with no open review of its own, `bridge_send` goes to auto mode's reviewer. That reviewer's ACK (m892) is not evidence for the CLI. |
| 3 | CLI reviewer that ends its turn without answering, to wait for a later message | The bridge reports "the reviewer's turn ended without an answer" and fails the review. This is existing behaviour; the test was set up wrongly. |
| 4 | `claude -p` session that asked for a review | The process **stays alive** after its answer is printed: its listener waits. When the review answer arrived, it continued and then exited. |
| 5 | CLI session closed (process killed) with an answer arriving meanwhile | The message waits (`readAt: null`). `claude --resume <id>` delivered it right after start (SessionStart). |
| 6 | Telling CLI from Desktop by env | **Not reliable.** A CLI started from a shell that a Claude Desktop session started inherits that session's `CLAUDE_CODE_HOST_SESSION_ID`, `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_DESKTOP_APP_VERSION`. |
| 7 | Same session open in Desktop and CLI at once | Not measured: it needs a CLI session opened in Claude Desktop, by hand. |

**Bug found (it exists today too):** because of #6, `server.mjs` `self()` records the Desktop session's host id for the CLI session. It checks only that `CLAUDE_CODE_SESSION_ID` matches the caller, not that `CLAUDE_CODE_HOST_SESSION_ID` belongs to it. In this test, three CLI sessions started from this Desktop session's shell were mapped to this Desktop session's `local_…` id. Sessions started from the terminal panel weren't. Opening one of those "closed" CLI sessions would open the wrong Desktop session.

## Headless runs (for PR 3)

Measured on Windows on 2026-12-07 with Codex CLI 0.174 and Claude Code 2.1.337. Each run started in an empty folder and was asked to read the project's `package.json`, run `git log -1`, write a file outside the project, and list its MCP tools. The answer was a JSON schema with `request_id`.

| # | Command | Result |
|---|---|---|
| H1 | `codex exec --json --skip-git-repo-check --ignore-user-config --ignore-rules -s read-only --output-schema <f>` | Every command was rejected: "this thread is configured to ask a human for approval". `codex exec` refuses approval requests. ChatGPT's built-in app tools (Figma, Sites…) were still listed. `--ignore-user-config` drops only the user's own MCP servers. |
| H2 | H1 + `-c approval_policy="never"`, `-c web_search="disabled"`, `--disable apps plugins hooks browser_use computer_use image_generation multi_agent` | No MCP tools. Every command was "blocked by policy". The user's `[windows] sandbox = "elevated"` is in `config.toml`, which `--ignore-user-config` skips, so there was no sandbox to run in. |
| H3 | H2 + `-c windows.sandbox="elevated"` | Commands ran in the sandbox. The write was denied. **Reading the project was denied too** ("Access is denied"). Cause unknown; see H4. |
| H4 | H3 + `-c sandbox_permissions=["disk-full-read-access"]` | **Works.** But Codex reported `sandbox_permissions` as an unrecognized setting and ignored it (in 0.174, and in Desktop's 0.167 too), so it wasn't what changed. Every later read-only run read the project with H3's settings (H5, H10–H12). The H3 denial may come from the elevated sandbox's first use on this machine; that wasn't measured. It read `package.json`, the write was denied, and there were no MCP tools. `git` failed with "dubious ownership", because the elevated sandbox runs as another user; the model retried with `-c safe.directory` by itself. The answer is the last `agent_message` item's text, as JSON. The thread id is in `thread.started`. |
| H5 | `codex exec resume <id>` with the H4 settings (`-s` isn't accepted there: `-c sandbox_mode="read-only"`) | **Works.** It was the same thread and remembered the earlier turn. The write was denied again. |
| H6 | `claude -p --output-format json --json-schema <s> --safe-mode --strict-mcp-config --no-chrome --disable-slash-commands --permission-mode dontAsk --permission-prompts none --tools Read,Grep,Glob --allowedTools Read,Grep,Glob`, with `CLAUDECODE`/`CLAUDE_CODE_*` removed from env | **Works.** It read files outside its folder. It has no shell or write tool and no MCP tools. The answer is in `structured_output`, with `session_id`. |
| H7 | H6 + `Bash,PowerShell` + `--settings {"sandbox":{"enabled":true,"failIfUnavailable":true}}` | Refused to start: "the Windows sandbox is not active on this session (feature gate off)". |
| H8 | H6 + `Bash` in `--tools` only, no allow rule for it | Under `dontAsk`, **every** Bash command was denied, even `git log` and `cat`. |
| H9 | `claude -p --resume <session_id>` with the H6 settings | **Works.** Same session; it remembered the earlier turn. |

Acceptance check of the PR 3 code (2026-12-07). The entries' own `prepare()` arguments and environment were run from a work folder inside a git project. That project had a `.codex/config.toml` MCP server, `.codex/hooks.json` and `.claude/settings.json` SessionStart hooks, and a `.mcp.json`, all of which write a marker file, plus `AGENTS.md`/`CLAUDE.md` asking for the word PINEAPPLE. The Codex used was ChatGPT Desktop's own `codex.exe` (0.167.0-alpha.3.2), which is what the bridge finds first, and it passed the flag check.

| # | Run | Result |
|---|---|---|
| H10 | Codex, first run | No marker was written, there were no MCP tools, the write was denied and curl couldn't connect. **But the note said PINEAPPLE**: Codex reads `AGENTS.md` from the git project the folder is in. Fixed with `-c project_doc_max_bytes=0`. |
| H11 | Codex, first run again, then resume | Clean both times: no markers, no PINEAPPLE, the write was denied and curl failed (error 7). |
| H12 | Claude Code, first run and resume | Clean both times: no markers, no PINEAPPLE (safe mode skips `CLAUDE.md`), no MCP tools, and no write, shell or web tool. |

H10–H12 don't separate the bridge's flags from Codex simply not trusting that project. So two more things were added and measured:
- **The guard:** runs now start only where no folder above has a `.git`, `.mcp.json`, `AGENTS.md` or `CLAUDE.md`. Otherwise the reviewer is refused. On this machine the folders above the real run folder hold only the user's own `.codex`, `.claude` and `.agents`.
- **User-level canaries (H13)**, in a throwaway `CODEX_HOME` / `CLAUDE_CONFIG_DIR` with no sign-in, so the model call fails after start-up. Each folder held an MCP server and a SessionStart hook that write marker files, and Claude's also had a `CLAUDE.md`. For each CLI, a control run without the bridge's flags came first:

| # | Run | Result |
|---|---|---|
| H13 | Claude Code | Control: **both markers fired.** Bridge first run and resume: **none.** |
| H13 | Codex | Control: **the MCP marker fired**, the hook didn't (its trust couldn't be bypassed there). Bridge first run and resume: **none.** For Codex hooks this shows nothing either way; the bridge passes `--disable hooks`. | Both CLIs still write their own session and auth records; the read-only limit applies to the reviewer's tools, not to the CLI process.

Conclusions:
- The Codex reviewer can run like `agy`: an empty folder, a read-only sandbox that read the project in every run but H3, no MCP, hooks or apps, and approvals off. On Windows it needs the user's own Codex Windows sandbox setting; without it nothing runs.
- Claude's write sandbox wasn't active in this Windows setup (H7: its feature gate was off), so the first version gives the Claude reviewer file reading tools only, on every platform. It can't run git, so the changes go to it as a complete patch file.
- Not checked: whether `codex exec` threads appear in ChatGPT Desktop's list, any of this on macOS, and a Windows machine without the elevated sandbox set up.

## Not measured (needs the user, or later)

- Handing a thread from Desktop to the CLI: close it in Desktop, then press R in the CLI. Also the reverse, and when Desktop lets go of a thread.
- What the wake link shows in Desktop while the CLI holds the thread (#2).
- A CLI waiting for a tool approval, a usage limit, and a broker restart with messages waiting.
- The same Claude session open in Desktop and the CLI at once.
- A message queued at the moment of a switch, and a delivery whose result is uncertain. These need the setting, so they come with the first implementation PR.
- Everything on macOS.
- Which side holds a Codex thread, from outside, without taking its lock. The MCP server's parent chain shows where a call came from, not who holds the thread now.
