// Interactive hosts use the same endpoint id in the app and its supported CLI.
// Bridge-run CLI reviewers use the separate HEADLESS adapter table.
export const CLAUDE_WHERE = "Claude Desktop or the Claude Code CLI";
const hosts = {
  openai: {
    name: "ChatGPT",
    peer: "claude",
    namedChat: "openai",
    listener: null, // Codex reads its thread queue
    everyTurnRefusal: null,
    reportsFolder: true,
    hasCliSessions: true,
    tools: null, // full MCP surface
  },
  claude: {
    name: "Claude Code",
    peer: "openai",
    namedChat: null, // an existing chat joins with a code
    listener: CLAUDE_WHERE,
    everyTurnRefusal: null,
    reportsFolder: true,
    hasCliSessions: true,
    tools: null,
  },
  antigravity: {
    name: "Gemini",
    peer: "openai",
    namedChat: "antigravity",
    listener: "Antigravity",
    everyTurnRefusal: "in the Antigravity App auto mode doesn't review every turn on its own (yet); turn it on without every_turn, and ask for reviews at the moments that matter.",
    reportsFolder: false,
    hasCliSessions: false,
    tools: ["bridge_link_join", "bridge_advise", "bridge_receive", "bridge_send", "bridge_status", "bridge_unlink", "bridge_review", "bridge_auto", "bridge_cleanup"],
  },
};

export const hostNames = Object.keys(hosts);
export const chatHost = (app) => Object.hasOwn(hosts, app) ? hosts[app] : null;
// Joining is always available, including for a host that can create its own chats.
const choices = new Set(Object.values(hosts).map((host) => host.namedChat ?? "join"));
choices.add("join");
export const chatReviewers = [...choices];

// An unqualified thread_id selects a Codex thread. Other ids are scoped to
// their reviewer host; the Antigravity App accepts UUIDs in either case.
export function namedEndpoint(app = "openai", id) {
  if (typeof id !== "string" || !id || !chatHost(app)?.namedChat) return null;
  return { app, id: app === "antigravity" ? id.trim().toLowerCase() : id };
}
