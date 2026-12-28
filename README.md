# agent-review-bridge

**Let Claude Code, Codex and Gemini review each other's work, in the desktop chats you already use.**

Ask for a second opinion on a plan or a change, or keep the same reviewer for a whole task. The reviewer reads the changes in your folders, and its verdict comes back into the working chat, where the agent fixes what holds up and asks again. Both sides are ordinary chats in Claude Desktop and ChatGPT Desktop, and optionally the Antigravity App for Gemini, on your own subscriptions: no API keys, and you can read the whole exchange in each app. Gemini can also review without a chat, run by the bridge through Google's Antigravity CLI.

![License: MIT](https://img.shields.io/badge/license-MIT-blue) ![Node 22+](https://img.shields.io/badge/node-22%2B-green) ![macOS | Windows](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey) ![Status: beta](https://img.shields.io/badge/status-beta-orange)

```mermaid
flowchart LR
    You(["You"]) -- "ask for a review" --> W["Claude Code<br/>writes the code"]
    W -- "review request" --> B{{"agent-review-bridge<br/>on your computer"}}
    B -- "what to review<br/>and how to read it" --> R["Codex<br/>reviews it"]
    R -. "reads the changes" .-> F[("your folders")]
    R -- "[CHANGES REQUESTED]<br/>must fix: …" --> W
    W -- "fixes, asks for round 2" --> B
    R -- "[APPROVED]" --> W
```

Claude Desktop and ChatGPT Desktop can each request and answer reviews. The bridge can create a visible reviewer chat in ChatGPT Desktop or, with the optional bridge plugin, in the Antigravity App. It can also create a visible Claude Code reviewer in Claude Desktop (opt-in via `"claudeDesktopAutomation": "on"` in [config.json](docs/configuration.md)) or connect by session UUID. For a review without opening a chat, the bridge can run Claude, Codex or Gemini through its CLI. See [Compatibility](#compatibility) for interactive terminal sessions.

> **Status: beta.** One-off reviews and auto mode were tested with the real apps on macOS and Windows, in both directions (October-November 2026). Gemini, both through its CLI and in the Antigravity App, was tested on macOS in December 2026. The Codex side works through parts of ChatGPT Desktop that an app update can change; see [Compatibility](#compatibility).

## Ways to work

| Mode | Say to your agent | What happens |
|---|---|---|
| **One-off review** | *"Ask Codex to review this change."* | One review of your changes; follow-up rounds go to the same reviewer. |
| **Plan review** | *"Get the plan reviewed by Codex before you start."* | The plan is reviewed before anything is built; then the agent shows you the plan and the verdict, and waits for your go-ahead. |
| **Auto mode** | *"Work with Codex on this."* | One reviewer chat for the whole task. The agent decides when to ask, at the moments that matter; a hook at the end of each turn catches changes it left unreviewed. |
| **Auto mode, every turn** | *"Auto mode, every turn."* | Every finished turn is reviewed, enforced by the apps' hooks rather than left to the agent: when a turn ends, the bridge sends it to the reviewer, whatever the agent did. Only "changes requested" interrupts the agent. |

From Codex, say the same with Claude: *"work with Claude on this"*. Gemini can review in any of these (*"have Gemini review this change"*), and a Gemini chat in the Antigravity App can ask Codex or Claude, except for every turn.

## Why

- **Two models catch more than one:** a second model reads the plan or the diff with fresh eyes and answers with a clear `[APPROVED]` or `[CHANGES REQUESTED]`.
- **Real chats, not a hidden process:** open the reviewer's chat at any time, read its reasoning, and talk to it.
- **The loop runs itself:** the verdict comes back into the working chat on its own; the agent fixes, pushes back with reasons where it disagrees, and asks again.
- **Your subscriptions, your machine:** no API keys and no extra service; the bridge runs locally.

**Why not another tool?** Headless CLI wrappers run the reviewer in a background process and hand you its output. Here the reviewer is usually a chat you can see and steer, it keeps its context across rounds, and in auto mode the agent asks for reviews itself at the moments that matter. (Claude, Codex and Gemini can also review through their CLIs.)

## Quick start

You need Node.js 22 or newer, git, and both desktop apps on the same computer, signed in: Claude Desktop with its Code tab, and ChatGPT Desktop with Codex. Gemini is optional and set up apart: see [Gemini as a reviewer](#gemini-as-a-reviewer) and [A Gemini chat in the Antigravity App](#a-gemini-chat-in-the-antigravity-app).

1. **Install:**

   ```bash
   git clone https://github.com/tolgaertunc/agent-review-bridge.git
   cd agent-review-bridge
   npm install
   node scripts/install.mjs
   ```

2. **Restart both apps.** Open ChatGPT Desktop normally, with its window open: it reads hooks only at startup.
3. **Trust the hooks in ChatGPT Desktop:** in its hook settings, review the agent-review-bridge hooks, trust them, then restart ChatGPT Desktop once more. (It skips a new or changed hook until you do.)
4. **Check the setup:** `npm run doctor`. It checks both apps' setup, including whether ChatGPT trusts the hooks, and prints a fix for each problem. It doesn't change your app settings.
5. **Try it.** In a Claude Code chat in one of your projects, with some uncommitted changes, say *"Use agent-review-bridge to ask Codex to review my uncommitted changes."* The bridge makes a Codex chat in ChatGPT Desktop (in the background), and its verdict arrives in your Claude chat as a new turn.

To remove it: `node scripts/install.mjs --uninstall`, then restart the apps.

<details>
<summary><b>What the installer changes</b></summary>

At user level, so it covers every project:

- Claude Code: adds the bridge's MCP server (`claude mcp add-json -s user`), adds its hooks to `~/.claude/settings.json`, and allows the bridge's own tools there without a permission prompt (a chat woken by the bridge can't wait for a click).
- ChatGPT Desktop: adds the MCP server to `~/.codex/config.toml`, its tools approved by default for the same reason, with the names of the bridge's [environment variables](docs/configuration.md#environment-variables) for ChatGPT Desktop to pass on, and its hooks to `~/.codex/hooks.json`.
- The Antigravity App, only with `--antigravity`: adds the bridge's plugin (its MCP server, hooks and a sidecar) under `~/.gemini/config/plugins/agent-review-bridge/` and enables it in the App's `config.json`. The headless Gemini reviewer needs no install.
- The bridge's own settings: writes `config.json` with the defaults if there is none (see [Configuration](docs/configuration.md)). One that is there is left as it is, and uninstalling keeps it.
- Before it edits `settings.json`, `config.toml` or `hooks.json`, it saves a copy next to each (`*.bak-<time>`). Your other settings and hooks stay as they are. The hooks point at this folder: re-run the installer if you move it.

</details>

**Where your code goes:** the bridge runs on your computer (a small local service on `127.0.0.1`). The review request, and whatever the reviewer reads from your folders, go to the reviewer's vendor: OpenAI when Codex reviews, Anthropic when Claude does, Google when Gemini does.

**Terms of use:** the bridge works through your own accounts in the official apps. Reviewers it runs itself (Gemini, Codex or Claude, through their CLIs) run in the background, unattended, on your account and its quota. Check OpenAI's, Anthropic's and, if you use Gemini, Google's terms for your plan yourself; using the bridge is your own responsibility.

## More things to say

- *"…with gpt-6.1-sol, high effort."* Picks the model and effort of a new Codex reviewer chat (checked against the models your ChatGPT Desktop offers).
- *"…and Gemini Neon high as a second reviewer."* Adds Gemini, run by the bridge; *"…in the Antigravity App"* makes it a chat there instead.
- *"Work with Claude Haiku in Claude Desktop."* With `"claudeDesktopAutomation": "on"` in `config.json`, use `bridge_auto` with `reviewer: "claude", model: "haiku"`. Add a Claude Code session UUID as `thread_id` instead of a model to reuse an existing Desktop chat. Then `bridge_send` works between reviews.
- *"Use the same Codex chat as last time."* The review continues there, with its earlier context.
- *"Auto mode, and I want two approvals: GPT and another Claude chat."* Keeps several reviewers; the work is approved only once all approve (see [Several reviewers](#several-reviewers)).
- *"Read my Codex chat 'Release checklist'."* Reads a chat of the other app on this computer, by its name; no review needed.
- *"Stop the reviews."* Turns auto mode off and closes any review still open. A review not handed to the reviewer yet is never sent.
- **Manual pairing:** to pair by code, ask for a join code and paste it into the chat that should review: *"join the agent-review-bridge link with code 3fa9c1"*. The reviewer can also be another chat of the same app, for a second model or a fresh context.

To see the whole exchange, open the reviewer's chat: requests arrive there starting with `CLAUDE:`, `CODEX:` or `GEMINI:`.

## How reviews work

Every answer is a decision, a short note, and up to three kinds of findings:

```text
[CHANGES REQUESTED]

The empty list case breaks the page.

Must fix:
- prices=[] throws in reduce (price.js:3): handle the empty list first.

Should fix (in this change, or say why not; doesn't block approval):
- No test covers a single price.

Nits (optional, don't block approval):
- Name the function averagePriceCents.
```

- **Only real problems block:** a must-fix item is something that would do concrete harm, or miss an explicit requirement, if approved as it is: a bug in conditions that realistically happen, a regression that matters, data loss, a security hole, or work that doesn't do what was asked. A real problem not worth another round is a should-fix item, and style or wording is a nit. Neither blocks approval.
- **Always a clear decision:** an approval with must-fix items, or a rejection without any, is refused.
- **The reviewer reads the changes itself:** the request says what to review and what deviated from the plan. For git paths it gives a read-only `git diff` command and lists the new files since the review's base separately. Outside git the reviewer reads the requested paths directly. Nothing is pasted unless the reviewer says it can't read them.
- **The fix loop:** after `[CHANGES REQUESTED]` the agent is told to fix what holds up, say why when a finding is wrong, and ask for the next round, which goes to the same reviewer with its previous answer. A later round checks that the must-fix items are fixed and what the fixes touched, rather than starting over. After the third `[CHANGES REQUESTED]` in a row the agent stops and asks you what to do; after 6 rounds the bridge refuses more (`AGENT_REVIEW_BRIDGE_MAX_ROUNDS`).
- **After an approval:** the agent fixes the should-fix items or says why not. They get no round of their own: the next review covers them. After the last one (before committing or saying it's done), edits made for them get one short review of their own in auto mode; otherwise the agent tells you what it changed.
- **Plan reviews:** the reviewer's `[APPROVED]` is not your approval; the agent waits for your go-ahead.

## Auto mode

For working with a second model throughout a task, without reviewing every small step. Turn it on in a chat (*"work with Codex on this"*, or `bridge_auto`) and the agent asks for reviews itself: before settling a direction, when the direction changes, when a step is done and before committing it, when stuck, before anything hard to undo, and before saying the work is done.

- **One reviewer chat for the whole task,** so it remembers what was agreed. From Claude, the bridge makes a Codex chat at the first review. From Codex, the default is a join code for the chat that should review; on Windows or a supported Mac with `"claudeDesktopAutomation": "on"` in `config.json`, it creates a visible Claude Code chat by default instead. You can also ask for a Codex chat. From a Gemini chat in the Antigravity App it works as from Claude. Gemini can be the reviewer too, through its CLI or as a chat in the App.
- **The end-of-turn check:** if the agent tries to end a turn with changes its reviewer hasn't approved, the check pauses it once for those changes and asks it to request a review or explain why it's stopping.
- **A channel between the two chats** for questions between reviews; a message from the reviewer wakes a Claude chat.
- Say "auto mode off" to stop; turning it on again starts fresh, with a new reviewer chat.

<details>
<summary><b>Auto mode in detail</b></summary>

- **The standing instruction** is given in full when auto mode is turned on and again after a compaction, and in short with each prompt. Small edits and questions go into the next review.
- **The reviewer chat:** from Claude it is a Codex chat the bridge makes at the first review, or one you name. From Codex use `reviewer: "join"` for a code, or `reviewer: "claude"` for a visible Claude Desktop chat (creating a new one requires Windows or macOS 15+, and `"claudeDesktopAutomation": "on"` in `config.json`). Either app can take the code, so the reviewer can also be another chat of the same app. From either app, `reviewer: "openai"` makes a Codex reviewer with your choice of `model` and `effort`, or `thread_id` picks an existing one. `reviewer: "gemini"` makes Gemini the reviewer, run by the bridge, and `reviewer: "antigravity"` a Gemini chat in the Antigravity App, new or by its id. If the reviewer chat is gone or you want another, say so: the next review gets a new one, and what was approved stays.
- **The reviewer watches the direction too:** besides the code, it says when the plan or scope looks wrong.
- **The end-of-turn check** never pauses while a review is waiting, nor twice for the same changes. It backs up the instruction; it isn't a lock.
- **A gentle reminder** comes after five of your messages without a review.
- **Plans:** a plan review the agent starts on its own in auto mode goes on once the reviewer approves it; a plan review you asked for still waits for your go-ahead.
- **One review of the whole work, if you want it:** after a long, multi-step job, once you say it's done, the agent asks once whether you want a single review covering all of it. It doesn't replace the reviews along the way.
- **Several folders:** the work can span several folders or files, git or not (say an iOS repo, then the same feature in the Android repo, from one chat). The end-of-turn check covers every folder or file named in a code review or when auto mode was turned on (a plan review's paths are only context); a folder the agent never names isn't checked.
- **The channel** (`bridge_send`): a Claude chat in auto mode listens between turns, so its reviewer's answer, or a message the reviewer starts, wakes it; a Claude reviewer listens the same way.

</details>

### Several reviewers

For critical work you can ask for more than one approval: *"auto mode, with a second reviewer"*, or for a single review *"have this reviewed by two ChatGPT chats, gpt-6-astra and gpt-6.1-sol"*. Auto mode keeps up to three extra reviewers besides its own (`bridge_auto` with `also`); each one can be a Claude Desktop chat on macOS, a ChatGPT chat the bridge makes at the first review (or one you name with `thread_id`), Gemini (run by the bridge, or a chat in the Antigravity App), or the chat that joins with a code, in any app. A one-off review names them the same way (`bridge_review` with `also`).

Every review then goes to all of them, each on its own. It is approved, and its paths with it, only once all of them approve: one approval never lets the work go on. Their answers arrive together, as one result, once the last one is in. The next round (`round_of`) goes to all of them again, since the work changed, and each one is told what the others said, so it can agree or push back. A reviewer that can't answer, or stops reviewing, counts as no answer: nothing is approved, and the agent can ask all of them again once. While auto mode has extra reviewers, only an approval from all of them counts: the agent can still consult one chat on its own, but that answer approves nothing. An approval covers the files as they were when the review was asked: a path that changed while the request was being put together is named as not verified and isn't approved, and the agent checks the files are unchanged before it relies on the approval. A change made and undone while the reviewers read the files can escape them, as with one reviewer: the agent is told not to change the reviewed files until the answers arrive. Extra reviewers work with the reviews the agent asks for at the moments that matter; not yet with [every turn](#every-turn) reviewed on its own.

### Gemini as a reviewer

Gemini can review for either app, alone or as one of several reviewers: *"auto mode, with gpt-6.2-sol high and Gemini Neon high as reviewers"*, or *"have Gemini review this change"*. It needs Google's [Antigravity CLI](https://antigravity.google/download) (`agy`), installed and signed in once; the bridge finds it by itself, and nothing else has to be set up (`doctor` shows whether it is there).

Gemini has no chat in an app here. For each request the bridge runs `agy` in the background, through your own Antigravity account and its quota, and the answer comes back like any other reviewer's: it has to approve too, it gets the next round with what the others said, and it keeps one conversation for the whole work. Each answer ends with the command that opens that conversation in a terminal (`agy --conversation <id>`).

- **Read-only:** each run gets settings of its own, which win over yours: no tools but reading files and running commands (no file writes, MCP or subagents) and, unless you turn it off, searching the web. Commands run only inside Antigravity's OS sandbox, where nothing of yours can be written to, temp folders included, and there is no network. It starts in a folder of the bridge's own, so the project's own agent rules and hooks don't load. This was checked on macOS with `agy` 1.5.24; an update could change it. On Windows it is untested; Antigravity's sandbox needs a recent Windows 11 there, and without it the commands are refused and the review fails.
- **Web search:** on by default, so Gemini can check a library's current documentation, for example. It goes through Google's own search tool. Gemini is told never to put text from your project in a query; that is an instruction, which the bridge can't check. To turn it off, set `"geminiWebSearch": "off"` in `config.json`, next to `rules.md`; it holds from the next review on, with no restart (Gemini then starts a new conversation, since one keeps the tools it began with).
- **No answer is never an approval:** a run that ends without one (a quota, a step that would have needed your approval, an hour without a verdict) is told to the agent with the reason, and it can ask again.
- **Only reviews:** it can't be messaged (`bridge_send`) and doesn't write code.

### Codex or Claude, run by the bridge

Codex and Claude can review the same way, with no chat in an app: *"have Codex review this, run by the bridge"* (`reviewer='codex'`) or *"have Claude Code review it"* (`reviewer='claude-code'`). For each request the bridge runs the Codex CLI (`codex exec`) or the Claude Code CLI (`claude -p`) in the background, through your own account and its quota. As with Gemini, the reviewer has to approve, gets the next round, and keeps one conversation for the whole work. Each answer ends with the command that opens it in a terminal (`codex resume <id>`, or `claude --resume <id>` run in the bridge's own folder). `doctor` shows whether each one can run.

- **Codex:** it starts in a folder of the bridge's own, without your `config.toml` (your MCP servers and settings) or execpolicy rules, and with ChatGPT's apps, plugins and hooks turned off. Its commands run in Codex's read-only sandbox: they can read your files but not write to them or reach the network, and nothing waits for an approval. (The CLI itself still keeps its own session and sign-in records.) It doesn't read a project's `AGENTS.md` either; whether your own `~/.codex/AGENTS.md` is left out too hasn't been checked. On Windows that sandbox is the one you set up in Codex (`[windows] sandbox` in `config.toml`), the one setting of yours the bridge passes on; without it, Codex reviews are refused. A Codex too old for the flags this needs is refused too, with the flag it lacks.
- **Claude:** it starts in safe mode (no CLAUDE.md, skills, plugins, hooks or MCP servers, yours or a project's; settings your organization manages still apply) with its file reading tools only. Claude Code's write sandbox wasn't active on the Windows setup this was tested on, so it gets no shell on any system. It can't run git, so the bridge writes each review's complete changes to a patch file it reads; if that file can't be written, nothing is sent. For the same reason it can't review [every turn](#every-turn).
- **Where they start:** in a folder inside the bridge's data folder. If that is inside a project (a `.git`, `.mcp.json`, `AGENTS.md` or `CLAUDE.md` there or in any folder above it, your home folder included when it has one of them, such as dotfiles kept in git), Codex and Claude reviews are refused, since that project's settings or instructions could load. Set `AGENT_REVIEW_BRIDGE_DIR` to a folder outside any project.
- Checked on Windows only (ChatGPT Desktop's own codex 0.167 and the npm Codex CLI 0.174, Claude Code 2.1.337, December 2026).

### A Gemini chat in the Antigravity App

Gemini can also review in a chat in the [Antigravity App](https://antigravity.google/download), where you can follow it. Set it up once:

```bash
node scripts/install.mjs --antigravity
```

This adds a plugin of the bridge's own to the App, which loads it by itself. Then say, for example, *"auto mode, with Gemini Neon high in the Antigravity App"*, and the bridge makes the chat, as it does in ChatGPT. Or name a chat you have open by the id you copy there: *"have the Gemini chat 6cf4cc28-… review this"*. A join code works too.

- **As with the other apps' chats:** the request arrives in that chat as a message and wakes it, the answer comes back by itself, the next round goes to the same chat, and you can message it. Its approval is required like any other's, alone or as one of several.
- **A chat the bridge makes can change your files and use the network without asking you.** By default its commands run in the App's Turbo mode, with no sandbox and hardly any questions; that it should only review is told to it, not enforced. Its file-writing tools are refused, through rules the bridge writes into the project the App has for its plugin (never into your own settings or projects), but in Turbo a review is sent even if they couldn't be written. To have its commands start in the App's terminal sandbox, where they can't write, set `antigravityApprovals` in `config.json` to `"user"` (it asks before any command leaves the sandbox) or `"auto"` (ones the App finds safe leave it without asking) (see [Configuration](docs/configuration.md#the-antigravity-chats-permissions)). What you always allow in the App stays allowed there, and not searching the web (`geminiWebSearch`) is only told to it.
- **A chat you name or that joins keeps its own model and permissions.** It is told to review read-only, but nothing enforces that; with the App's "Auto" preset it may run commands outside the sandbox without asking.
- **The model** is checked: the bridge needs the Antigravity CLI (`agy`) to know the names, and uses a new chat only if its first turn really ran on the model asked for. Without a model, the App's own choice is used.
- **A busy chat** gets the request at its next step, not after its turn. A deleted chat, a turn that fails or one that ends without an answer is told to the agent with the reason.
- **The App has to be open;** if it isn't, you are asked first. After an update of the bridge, restart it like the other two.
- **The other way round:** a Gemini chat in the App can ask ChatGPT or Claude for reviews, once or in auto mode, as a Claude chat does: *"auto mode, with gpt-6.2-sol high"*. The answer arrives in that chat and wakes it, and auto mode's end-of-turn check holds its turns. It has to name its folders (`paths`), since the App doesn't tell the bridge, and auto mode there doesn't review every turn on its own yet.
- Checked on macOS with Antigravity 2.38.0. It relies on the App's documented plugins, hooks, sidecars and permission rules, and on the chat's id in its tool calls and the project file's form, which aren't documented.

### Every turn

Auto mode can also review **every turn**, deterministically: the reviews don't depend on the agent remembering to ask. When a turn ends, the app's `Stop` hook hands it to the bridge, and the bridge sends it to the reviewer chat, whatever the agent did (what you asked, the agent's final answer, a summary of the turn's changes, and the command that shows them). Turn it on with *"auto mode, every turn"* (`bridge_auto` with `every_turn`), or for every chat by default with `{ "autoReviews": "every-turn" }` in `config.json`, next to [your rules](#your-rules).

- **Only "changes requested" interrupts the agent,** for the fix loop. An approval comes quietly with the chat's next prompt.
- **No end-of-turn check and no reminder:** every turn is reviewed anyway.

<details>
<summary><b>Every turn in detail</b></summary>

- **The fix loop:** after "changes requested", the agent's next turn is reviewed as the next round. After the third "changes requested" in a row, turns aren't reviewed until you write. An approval comes with the next prompt as one line, or in full with its should-fix items or nits, or when it ends a fix loop. The agent still asks for a plan review before settling a direction.
- **Reviews wait their turn:** one review per chat is out at a time and the next waits for it. While ChatGPT is closed or at its usage limit, reviews wait and go once it can answer, and a review that fails is sent again. Past ten waiting turns the oldest are dropped, and said (their changes are in the next review). A turn you stopped isn't reviewed on its own: its changes are in the next review too.
- **A reviewer's own turns aren't reviewed,** so two chats that review each other don't go round.
- The full rules (queues, retries, what is dropped and when) are in the [reference](docs/reference.md#every-turn-in-detail). Every-turn auto mode replaced the earlier advisor mode; see the [changelog](CHANGELOG.md).

</details>

## Your rules

Standing instructions for every agent working through the bridge, in either app, go in one optional file: `~/.config/agent-review-bridge/rules.md` on macOS and Linux (or `$XDG_CONFIG_HOME/agent-review-bridge/rules.md`), `%APPDATA%\agent-review-bridge\rules.md` on Windows. Write plain sentences:

```markdown
Always answer in Turkish.
Never commit without my approval; staging is fine.
When you review, don't run the tests.
```

The file (up to 8,000 characters) reaches every chat that is linked or has just had a bridge message, with each prompt and with the bridge's tool results. It never travels inside a message from the other agent, so that agent can't forge your rules. What you say in a chat comes first. These are instructions, not enforcement.

## Settings

Every setting and its values: [docs/configuration.md](docs/configuration.md).

## Cleaning up the chats the bridge made

The bridge opens chats as it goes: ChatGPT threads named `Agent review bridge · …`, its headless Gemini reviewer's conversations, Gemini chats in the Antigravity App. To delete them, run the command yourself in any of the apps: `/agent-review-bridge-cleanup` in Claude Code and the Antigravity App, the `agent-review-bridge-cleanup` skill in ChatGPT, with `codex`, `gemini` or `all` (the default).

- **A list first:** the agent shows what would go and deletes nothing. Only your answer to that list deletes them, for good.
- **Only what the bridge made:** chats it keeps a record of, plus older ChatGPT threads that still carry its name (marked as not on record). A chat you opened and brought in is never touched, nor one you renamed, a fork you made of a bridge thread, or any chat a review or auto mode is using.
- **Only on your command:** the agent can't start it on its own, and a chat that reviews for another can't run it at all.
- **The Antigravity App** has no documented way to delete a chat, so the bridge's sidecar uses the App's own internal one and checks afterwards that the chat is gone; the App has to be open.

## When the other side is closed

If your agent starts something with the other side and it is closed (ChatGPT Desktop isn't running, or the Claude Code session isn't open), nothing is sent: the agent asks you whether to open it, and if you agree, the bridge opens ChatGPT Desktop, or that exact Claude Code session in Claude Desktop, and sends. Say "always" and it won't ask again (`"openClosedApps": "always"` in `config.json`). A Claude Code session the bridge can't open itself (one Claude Desktop's record doesn't tie to Desktop, such as a CLI session) isn't sent to: the agent asks you to open it in Claude Desktop or resume it in a terminal, with the command. The exception is `bridge_send` through auto mode's pairing: it queues the message, which waits until that session's turn ends or it is open again; if the session isn't just busy, the agent also gets the command, in case you want it open now.

A Claude Code session that is only busy isn't closed: still in a turn the bridge handed it a message in (say, a reviewer finishing up right after its answer), it gets what's sent when that turn ends, without asking you.

For a review the agent asks for, if the Claude reviewer hasn't picked up its request after 30 minutes and is neither listening nor still considered busy, you're told. A single-reviewer request is taken back; with several reviewers the group stays open and you get a warning. You can open the reviewer or cancel with `bridge_unlink`, which closes that chat's other open reviews too. Auto mode's every-turn reviews wait for their reviewer instead.

The same goes for the Antigravity App when a Gemini chat there should get a request; Gemini run through its CLI needs no app.

When a review is sent, let the requesting turn end. ChatGPT Desktop queues permission notices and replies behind a running turn. The bridge marks permission notices with ❗❗❗ and tries to remove unchanged notices still queued when the answer arrives.

Messages the bridge sends on its own don't ask. A message for a closed Claude session waits until you open it unless automatic reopening is enabled and Desktop can confirm the session. Auto mode's review of a turn waits while ChatGPT is closed and goes once it's open (or, with `"openClosedApps": "always"`, opens it). The bridge's other messages to Codex start ChatGPT Desktop with its wake link. With `"codexWake": "never"` (the Codex CLI), or `"auto"` where the bridge doesn't find ChatGPT Desktop (it then acts as `"never"`), none of this holds for Codex: ChatGPT Desktop is never asked about, opened or waited for (see [Compatibility](#compatibility)).

## Privacy and safety

- **What is sent:** the agent's review request (or, when every turn is reviewed, your message for that turn and the agent's final answer), and whatever the reviewer reads from your folders. It goes to the reviewer's vendor. `include_diff` also pastes the changes into the request, for a reviewer that can't read the paths. A Gemini reviewer's request and what it reads go to Google, under your Antigravity account's data settings. The request and the answer of a run lie in a folder only you can read (`runs` in the bridge's state folder) until the answer is taken in.
- **Secret paths are filtered by name:** file lists, diffs and commands exclude paths matching patterns such as `.env*`, key and certificate extensions, `*secret*`, `*credential*`, `.netrc`, `.npmrc`, and folders such as `secrets/`, `.ssh/`, `.aws/`; the reviewer is told not to open them. In git folders these patterns are case-sensitive, so names such as `.ENV` or `ID_RSA` can still be included. Outside git the matching ignores case. This is no content scan: a secret inside another file, in the agent's request, in your messages or in an agent's answer is sent as it is.
- **The other agent can't give orders:** its messages are marked as agent messages, not user instructions, and can't authorize anything.
- **Read-only controls for Codex and Gemini:** in Codex through its sandbox (unless you choose another with `codexSandbox`, see [Configuration](docs/configuration.md#the-chatgpt-chats-permissions)); in the Antigravity App only its file-writing tools are refused (see [A Gemini chat in the Antigravity App](#a-gemini-chat-in-the-antigravity-app)). Gemini run through its CLI gets read-only settings of its own. A chat that joins with a code keeps its own permissions; it is told not to act on the project.
- **Reading a chat sends it to the reader's vendor.** Agents are told to read only a chat you asked for, and chats that review for another chat can't read chats (`"readChatsInReviewers": "allow"` in `config.json` changes that).
- **Local only:** the bridge's broker listens on `127.0.0.1` and requires a token. Its state lives in your user folder; old messages are pruned after a day (read) or a week.

## Compatibility

- **Apps:** Claude Desktop (its Code tab) and Codex in ChatGPT Desktop, on macOS and Windows. Optionally the Antigravity App for Gemini chats, checked on macOS only.
- **CLIs:** the Claude Code CLI uses the same setup as Claude Desktop. On Windows (December 2026), checked by hand:
  - the bridge's wake reaches an idle CLI session;
  - a message for a closed session waits, and arrives when the session is resumed.

  The bridge reopens a closed session itself only when Claude Desktop's own record ties it to Desktop. Otherwise it asks you to open it in Claude Desktop, or gives the command that resumes it in its folder: `claude --resume '<id>'`, run only once the shell is in that folder, which is taken literally. `bridge_status` and `doctor` show where each linked chat was last seen calling from (`app` or `cli`). That is an observation, not who has the chat open now. None of this has been checked on macOS.

  The Codex CLI shares ChatGPT Desktop's chats. A message the bridge queues for a Codex chat is run by whichever has that chat open: the CLI, or ChatGPT Desktop. Codex lets only one of them have a chat at a time. By default the bridge also wakes ChatGPT Desktop, which then runs a message for a chat open nowhere. To use the Codex CLI, set `"codexWake": "never"` in `config.json` (where the bridge doesn't find ChatGPT Desktop, `"auto"`, set or by default, already acts that way: it looks for the codex the app installs in its usual place, so a Desktop installed elsewhere isn't found):
  - ChatGPT Desktop is never woken, opened or waited for.
  - A chat open in the CLI runs the message there.
  - A chat open nowhere keeps it until you open it: the agent gives you `codex resume '<id>'`.
  - A new reviewer chat the bridge makes is open nowhere at first. Open it that way, or have a Codex CLI chat you already have join with a code.

  If `codexWake` has a value other than these two, the one read before stays. If no valid value was ever read, for example because `config.json` was broken from the start, nothing goes to a Codex chat until the file is fixed: the chat is told once, with your next message there, that one waits. Messages that were waiting then go.

  This setting doesn't make messages run in the CLI. It only stops the bridge from waking Desktop: a chat still open in ChatGPT Desktop can run them there, and the agent is warned when that chat was last seen calling from Desktop. Without ChatGPT Desktop installed, the bridge uses the `codex` on your PATH. All of this was checked on Windows only (Codex CLI 0.174, December 2026). The hand-over between Desktop and the CLI, and what the Codex CLI's hooks do in auto mode, haven't been checked yet.
- **Gemini:** a reviewer run by the bridge needs Google's Antigravity CLI (`agy`), checked on macOS. The Antigravity App side relies partly on things the App doesn't document (see [A Gemini chat in the Antigravity App](#a-gemini-chat-in-the-antigravity-app)), so an App update can affect it.
- **The Codex side** uses the Codex App Server bundled with ChatGPT Desktop, which OpenAI documents as experimental. Delivering a message also uses the app's own thread queue and its `codex://threads/wake/<id>` link, and the notice that a reviewer may be waiting for your approval reads the app's local rollout records. These aren't public interfaces, so a ChatGPT Desktop update can affect the bridge.

## Troubleshooting

Run `npm run doctor` first; it prints a fix for each problem it finds.

- **Codex never reviews anything:** its hooks may be untrusted. Restart ChatGPT Desktop normally, with its window open, trust the hooks, and run `doctor`.
- **"Claude session isn't listening":** open that Claude Code session in Claude Desktop, or resume it with the Claude Code CLI (`claude --resume <id>`, in the folder it started in); it picks up waiting messages when it starts.
- **Nothing happens after an update:** re-run `node scripts/install.mjs` (with `--antigravity` if you use the App) and restart the apps. Then run `npm run doctor`. If it reports ChatGPT hooks as new or modified, review and trust the agent-review-bridge hooks in ChatGPT Desktop's hook settings, restart ChatGPT Desktop again, and re-run `doctor`.
- **A variable you set for the bridge has no effect in ChatGPT Desktop:** set it in ChatGPT Desktop's environment, not in an env table of `config.toml` (that one reaches the bridge's server, not its hooks). Restart ChatGPT Desktop and run `doctor`; its "variables configured" and "running server" lines say what that app's server gets (see [Environment variables](docs/configuration.md#environment-variables), with what to do on macOS).
- **On Windows, ChatGPT Desktop keeps the bridge's data in its private copy of AppData:** `doctor`'s "running server" line says so. Quit ChatGPT Desktop, move that private folder aside, run `node scripts/install.mjs` (it makes the real folder), and open ChatGPT Desktop again.
- **Gemini isn't found:** install the Antigravity CLI and sign in once, or set `AGENT_REVIEW_BRIDGE_AGY_BIN`; `doctor` shows which one is used.
- **A Gemini chat in the App never answers:** run `node scripts/install.mjs --antigravity` and restart the App; `doctor` checks its plugin and sidecar.
- **The installer can't find the Claude Code CLI:** it prints the `claude mcp add-json` command to run yourself, or set `AGENT_REVIEW_BRIDGE_CLAUDE_BIN` and run it again.
- **The bundled `codex` isn't found:** set `AGENT_REVIEW_BRIDGE_CODEX_BIN` to the `codex` the bridge should run; `doctor` shows which one is used. That only chooses the CLI: it doesn't tell the bridge that ChatGPT Desktop is installed. The bridge wakes ChatGPT Desktop only where it finds the `codex` the app installs in its standard place (`%LOCALAPPDATA%\OpenAI\Codex\bin` on Windows, `ChatGPT.app` in `/Applications` or `~/Applications` on macOS); otherwise `"codexWake": "auto"` acts as `"never"`.

## Known limits

<details>
<summary><b>What the bridge can't do, or doesn't do yet</b></summary>

- **The reviewer reads the changes itself,** so how carefully it reads is up to the model. In auto mode an approval covers only what was there when the review was asked for: a change made while the review ran stays unreviewed.
- **The end-of-turn check is a safety net,** not a guarantee: it pauses an agent once for the same changes, and can't stop what happens inside a turn. It doesn't run git's filters, so a repository with line-ending conversion may ask for one review too many after a commit.
- **Claude Desktop automation** is opt-in (`"claudeDesktopAutomation": "on"` in `config.json`) and needs a signed-in Claude Code CLI. On macOS it also needs macOS 15 or newer, Swift and Accessibility permission for the app running the bridge. On Windows it leaves Claude in front. A new reviewer costs two setup turns. The bridge imports a CLI session, briefly focuses Desktop and submits a fixed connection check in an empty composer. Claude keeps its normal permissions and is instructed to review read-only. The model and effort are requested for the seed. Check the Desktop selector for the effective settings. A retry of the same request within 30 minutes can reuse a saved seed after an import or activation error. Desktop may choose a different effort. Desktop chats stay in your history until you remove them in Claude.
- **Claude delivery** uses a background hook that re-arms after turns. On Windows or a supported Mac with `"claudeDesktopAutomation": "on"`, the bridge can restart a lost listener for a reviewer it created. It waits for keyboard and mouse inactivity before background activation. Your own existing chats always require explicit permission (`open: true`, even with `"openClosedApps": "always"`) before running a connection check. A draft, a locked screen, an app update or a permission prompt can prevent activation. A Claude reviewer in its default permission mode may ask you to approve the `git` command each review gives; until you do, the review waits (you're told).
- **Either chat may compact its context.** Requests carry what the reviewer needs, and a reviewer gets its waiting reviews back when its session starts again. A reviewer that loses track ends its turn without an answer; the requester is told and can ask again.
- **After an update, quit and reopen the apps.** An app still running the old version is refused by the new one, with a note to restart it.
- **Reading chats** covers only the other app's chats stored on this computer (not chatgpt.com or claude.ai chats, nor cloud sessions) and finds them by name or id rather than by their text. Codex chats are read through the Codex App Server; Claude Code sessions from their transcript files, whose format isn't documented.
- **Gemini in the Antigravity App** can't review every turn on its own as a working chat, gets no bridge notes with your next prompt (the App has no prompt hook), can't read chats, and has to name its folders. A chat stopped by hand in the App, and the App with its terminal sandbox off, weren't checked live.
- More detailed limits (the state file on Windows, very large repositories, reading long sessions) are in the [reference](docs/reference.md#detailed-limits).

</details>

## Reference

For agents and contributors: [docs/reference.md](docs/reference.md) has the MCP tools and their arguments, how the bridge works inside (requests, hooks, broker, waking each app, identity, failures and approval notices), every turn and reading chats in detail, and the tests and repository layout.

## Contributing

Issues and pull requests are welcome. Run `npm test` before a pull request. GitHub Actions also runs the suite with Node 22 on macOS, Windows and Ubuntu for pull requests and pushes to `main`. When you report a bug, include your OS, the apps' versions and the output of `npm run doctor`, with tokens, personal paths and project or chat content removed. For a security problem, see [SECURITY.md](SECURITY.md).

## Authors

Created by [Tolga Ertunç](https://github.com/tolgaertunc) and developed with [Emre Ertunç](https://github.com/emreertunc).

## License

[MIT](LICENSE). You can use, change and share it freely; copies must keep the copyright and license notice, as the MIT license requires.
