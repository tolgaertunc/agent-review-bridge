// Shared by the tests that use the bridge over MCP: src/server.mjs as a real
// process with a client connected to it, and what its tools answer. Not in
// testkit.mjs, so that a test without a server doesn't load the MCP SDK.

import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const server = path.resolve(import.meta.dirname, "../src/server.mjs");

// a server for that side (claude, openai or antigravity), and the client
// connected to it under that name; closing the client ends the server
export async function connectServer(name, side, env = process.env) {
  const client = new Client({ name, version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, "--side", side], env, stderr: "ignore" }));
  return client;
}

// what a tool answered, the values as they came (isError may be undefined); an
// error is the caller's to check
export const reply = (r) => ({ text: r.content.map((x) => x.text).join("\n"), is: r.structuredContent, isError: r.isError });
