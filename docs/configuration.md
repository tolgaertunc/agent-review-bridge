# Configuration

Everything here is optional: each setting has a default.

## Where the files are

| What | Windows | macOS | Linux |
|---|---|---|---|
| `config.json` (settings) and `rules.md` ([your rules](../README.md#your-rules)) | `%APPDATA%\agent-review-bridge\` | `~/.config/agent-review-bridge/` | `~/.config/agent-review-bridge/` |
| The bridge's own data | `%LOCALAPPDATA%\agent-review-bridge\` | `~/Library/Application Support/agent-review-bridge/` | `~/.local/state/agent-review-bridge/` |

## config.json

The installer writes it with the defaults if there is none, and never changes one that is there. Changes need no restart. `npm run doctor` shows each setting and warns about values it doesn't take.

```json
{
  "openClosedApps": "ask",
  "autoReviews": "key-moments",
  "geminiWebSearch": "on",
  "codexWake": "auto",
  "codexSandbox": "read-only",
  "codexApprovals": "user",
  "antigravityApprovals": "turbo",
  "claudeDesktopAutomation": "off"
}
```

| Setting | Value | What it does |
|---|---|---|
| `openClosedApps` | `"ask"` (default) | Asks you before opening a closed app or session |
| | `"always"` | Opens it without asking (except running an automated UI connection check on your own existing Claude Desktop chat, which still requires your explicit permission via `open: true`) |
| `autoReviews` | `"key-moments"` (default) | Auto mode: the agent asks for reviews when it matters |
| | `"every-turn"` | Auto mode: every turn is reviewed |
| `geminiWebSearch` | `"on"` (default) | Gemini reviewers can search the web |
| | `"off"` or `false` | Those the bridge runs can't; a chat it makes in the Antigravity App is only told not to |
| `codexWake` | `"auto"` (default) | A message for a ChatGPT chat wakes ChatGPT Desktop, if it is found |
| | `"never"` | It never does (for the Codex CLI) |
| `codexSandbox` | `"read-only"` (default) | ChatGPT chats the bridge makes can't write files |
| | `"workspace-write"` | They can write in their folder and temporary folders, without network |
| | `"danger-full-access"` | No sandbox: they can write anywhere and use the network |
| `codexApprovals` | `"user"` (default) | You approve those chats' requests to go beyond their sandbox |
| | `"auto"` | ChatGPT's own reviewer does ("approve for me") |
| `antigravityApprovals` | `"turbo"` (default) | Gemini chats the bridge makes in the Antigravity App run commands with no sandbox and hardly any questions: their commands can change your files and use the network (its Turbo preset) |
| | `"auto"` | Commands the App finds safe leave the App's sandbox without asking; risky ones still ask (its Auto preset) |
| | `"user"` | They ask you before a command leaves the App's sandbox (its Request Review preset) |
| `readChatsInReviewers` | not set (default) | Chats that review for another chat can't read your other chats |
| | `"allow"` | They can |
| `claudeDesktopAutomation` | `"off"` (default) | Claude Desktop UI automation is off; visible Claude chats pair manually with `reviewer: "join"` (existing Desktop sessions can still be named by `thread_id`) |
| | `"on"` | Enables Claude Desktop automation on macOS and Windows: creating visible Claude Desktop chats, sending connection checks through the app's window, and background listener recovery |

- **Any other value** counts as the default, but for `antigravityApprovals` as `"user"`. For `codexWake`, the last valid value stays; with none, messages for ChatGPT chats wait.
- **A file that can't be read** (broken JSON, say): the settings last read stay, or the defaults for a process started since (`antigravityApprovals`: `"user"`), and the bridge doesn't write over it. `npm run doctor` says what's wrong.

### The ChatGPT chats' permissions

`codexSandbox` and `codexApprovals`:

- Apply only to ChatGPT chats the bridge makes. Your own chats keep theirs.
- Are set when a chat is made, and again before each message to it.
- Can't be changed while the chat is open elsewhere, usually in ChatGPT Desktop. The message still goes, and the agent is told once; `bridge_status` lists the chat under `permissionsNotApplied`. If they can't be set for another reason, the message waits and is tried again every two minutes, for up to six hours from when it was first held; then whoever waits is told it wasn't sent. A chat ChatGPT says doesn't exist ends it at once. A chat the bridge made gets one message at a time, with the settings as they are when its turn comes.
- Don't make `"read-only"` absolute: an approved request can still write. With `"auto"`, you aren't asked.
- Are checked on Windows only (ChatGPT Desktop 26.1123). In a temporary folder not on Codex's trusted list, chats ran read-only whatever was set.

### The Antigravity chats' permissions

`antigravityApprovals` applies only to Gemini chats the bridge makes in the App, and is set before each message to them.

- On Windows, a chat with `"user"` can't see the changes under review: the App refuses it git and the bridge's patch file. Use `"auto"` or `"turbo"` there, or `include_diff`.
- With `"user"`, every command asks where the App's sandbox is off or not available. The bridge can't see that a chat waits for you.
- Auto and Turbo may need an administrator's permission on business accounts.
- If the App can't be set to your choice and could ask less than you want, the review isn't sent and the agent is told why.

### Claude Desktop automation

`claudeDesktopAutomation` is `"off"` by default because it relies on undocumented Claude Desktop internals (local session records, `claude://resume`, and UI actions through macOS Accessibility or Windows UI Automation) that an app update or vendor policy change can affect.

- Set `"claudeDesktopAutomation": "on"` in `config.json` (no restart needed) on macOS or Windows to let the bridge create visible Claude Desktop reviewer chats automatically, send connection-check probes, and recover missing listeners in the background.
- On macOS it requires macOS 15 or newer (`/usr/bin/lockf` fd locking), Claude Desktop, Claude Code CLI, Swift (Xcode Command Line Tools), and macOS Accessibility permission for the host app running the bridge (for example ChatGPT Desktop).
- On Windows it requires Claude Desktop and the Claude Code CLI; Windows PowerShell runs the bridge's script. A connection check brings Claude to the front, and the window you had there doesn't come back by itself. In the background the bridge starts one only after 10 seconds without keyboard or mouse input.
- Even with `"openClosedApps": "always"`, running an automated UI connection check on one of your own pre-existing Claude Desktop chats still requires your explicit approval (`open: true`) so the bridge never submits UI input into a personal chat unasked.
- Leave it `"off"` to keep manual pairing (`reviewer: "join"`) everywhere and avoid any UI automation.

## Environment variables

Restart the apps after changing one.

- **ChatGPT Desktop** gives the bridge only the variables its entry in `~/.codex/config.toml` names. The installer names every one in the tables below there (`env_vars`): by name, so their values come from ChatGPT Desktop's own environment and none is written into the file. An install from before this needs `node scripts/install.mjs` again.
- **Restart ChatGPT Desktop** after setting or changing one: it passes on the environment it started with.
- **On macOS,** an app opened from the Dock or Finder doesn't get the variables your shell profile sets. Set them with `launchctl setenv NAME value` (until the next login), then restart the app.
- **Not in an env table of `config.toml`** (`[mcp_servers.agent_review_bridge.env]`): ChatGPT Desktop passes that table to the bridge's server only, not to its hooks, so the two would use different settings (a different data folder, say). The installer warns about one, and stops before replacing `env = {...}` or `env.NAME = ...` in the server's table, even inside the managed block.
- **Then run `npm run doctor`.** Its "variables configured" line says whether `config.toml` forwards each one; "running server" compares the data folder, settings folder, port and expected variable names of each verified ChatGPT Desktop server with your environment. It checks the presence of variables without recording their values. If they differ, restart ChatGPT Desktop.
- **On Windows,** ChatGPT Desktop is a Store app. If the bridge's data folder doesn't exist yet when its server first runs, Windows can put the folder in the app's private copy of AppData (`%LOCALAPPDATA%\Packages\OpenAI.Codex_...\LocalCache\Local\...`), where the other apps don't see it. So the installer makes the data folder first. Doctor's "running server" check reports that case too; the fix is in the [README's troubleshooting](../README.md#troubleshooting).

| Variable | Value | Default |
|---|---|---|
| `AGENT_REVIEW_BRIDGE_CONFIG_DIR` | Folder of `config.json` and `rules.md` | [see above](#where-the-files-are) |
| `AGENT_REVIEW_BRIDGE_DIR` | Folder of the bridge's own data | [see above](#where-the-files-are) |
| `AGENT_REVIEW_BRIDGE_PORT` | The bridge's local port; the same for every app | `7457` |
| `AGENT_REVIEW_BRIDGE_MAX_ROUNDS` | Most review rounds without approval; a whole number above 0 | `6` |
| `AGENT_REVIEW_BRIDGE_LISTEN_MAX_S` | Seconds an idle Claude session listens for messages; at most the default | `2147423` (~24.8 days) |
| `AGENT_REVIEW_BRIDGE_CODEX_BIN` | Path of `codex` | found by itself |
| `AGENT_REVIEW_BRIDGE_CLAUDE_BIN` | Path of `claude` | found by itself |
| `AGENT_REVIEW_BRIDGE_AGY_BIN` | Path of `agy`, the Antigravity CLI | found by itself |
| `AGENT_REVIEW_BRIDGE_AGENTAPI_BIN` | Path of the Antigravity App's `agentapi` | `agentapi`; on Windows the program its `.bat` runs |
| `AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR` | The Antigravity App's settings folder | `~/.gemini/config` |
| `AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR` | Claude Desktop's session records | its standard folder |

The bridge also follows the apps' and the system's own:

| Variable | Value | Default |
|---|---|---|
| `CODEX_HOME` | Codex's folder | `~/.codex` |
| `CLAUDE_CONFIG_DIR` | Claude Code's folder | `~/.claude` |
| `CLAUDE_CODE_SKIP_PROMPT_HISTORY` | `1`, `true`, `yes` or `on`: Claude reviewers the bridge runs are refused, since they need saved sessions. `0`, `false`, `no` or `off`: they work | not set: they work |
| `ANTIGRAVITY_APP_DATA_DIR` | The Antigravity App's data folder | `~/.gemini/antigravity` |
| `XDG_CONFIG_HOME` (macOS, Linux) | Parent of the settings folder | `~/.config` |
| `XDG_STATE_HOME` (Linux) | Parent of the data folder | `~/.local/state` |

To log every hook run, for diagnosis, put an empty file named `debug-hooks` in the data folder; the log is `hooks.jsonl` there. Each bridge server also writes `servers/<side>-<pid>.json` there when it starts (the folders and port it uses and the names of the variables it got, no values), which doctor reads. `AGENT_REVIEW_BRIDGE_SIDE` (`claude`, `openai` or `antigravity`) names the app a server started without `--side` works for; the installer passes `--side`, so it isn't needed. Variables named `AGENT_REVIEW_BRIDGE_TEST_*` or `AGENT_REVIEW_BRIDGE_FAKE_*`, and `AGENT_REVIEW_BRIDGE_NO_SHORT_NAMES`, are for the project's tests only.
