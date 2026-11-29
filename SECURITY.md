# Security

agent-review-bridge runs on your computer, works through your signed-in desktop apps, and handles your code and chats. Please report security problems privately, not in a public issue.

## Reporting

Use GitHub's private vulnerability reporting on this repository (Security, then "Report a vulnerability"). If that isn't available, open an issue that only asks the maintainers for a private contact, with no details of the problem.

In your private report, include what you found, how to reproduce it, and which version (commit) you ran. Remove tokens, personal paths, and any project or chat content you don't want to share.

## What's in scope

- The local broker (`127.0.0.1`, token-protected) and its state files.
- The hooks and the MCP server the installer adds to Claude Code and ChatGPT Desktop, and what they read or send.
- Messages between the two agents: an agent's message must not be able to pass as the user's instruction or authorize anything.
- Secret files being left out of review requests, diffs and commands.

Problems in Claude Desktop, ChatGPT Desktop or their models themselves belong with Anthropic or OpenAI.
