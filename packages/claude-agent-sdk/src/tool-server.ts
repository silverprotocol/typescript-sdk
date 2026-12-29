/**
 * tool-server.ts: Claude Code names a tool of an MCP server
 * `mcp__<server>__<tool>`. The event keeps that name, which is the one a rule
 * or a hook uses, and says the server beside it.
 */
const MCP_NAME = /^mcp__(.+?)__./;
/** A server's name as Claude Code writes it into a tool's. */
const written = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, "_");

/** The same where the opening message is not at hand: undefined if the name can be read in two ways. */
export function serverByName(tool: string, connected: readonly string[]): string | undefined {
  const isOneWay = tool.replace(/^mcp__/, "").split("__").length === 2;
  return isOneWay || connected.some((s) => tool.startsWith(`mcp__${written(s)}__`)) ? serverOf(tool, connected) : undefined;
}

/** The server a tool belongs to, or undefined for any other tool. `connected` are the names the session's opening
 *  message gives: a name can hold the sign that ends it, and only they tell. */
export function serverOf(tool: string, connected: readonly string[]): string | undefined {
  const known = connected.filter((s) => tool.startsWith(`mcp__${written(s)}__`)).sort((a, b) => b.length - a.length)[0];
  return known ?? MCP_NAME.exec(tool)?.[1];
}

/** Who gives a tool's result: Claude Code itself, a server that the app connected, or the app, also where nothing says it. */
export type Giver = "built-in" | "server" | "app";

/** The giver of a tool's result, by the servers that the session's opening message lists. A server in the app's own process
 *  has the `source` `sdk` there (seen on SDK 0.3.339 and 0.3.358). */
export function giverOf(tool: string, connected: readonly { readonly name: string; readonly source: unknown }[]): Giver {
  if (!tool.startsWith("mcp__")) return "built-in";
  // A name can be read in two ways: each server that fits has to be another's.
  const fitting = connected.filter(({ name }) => tool.startsWith(`mcp__${written(name)}__`));
  return fitting.length > 0 && fitting.every(({ source }) => typeof source === "string" && source !== "sdk") ? "server" : "app";
}
