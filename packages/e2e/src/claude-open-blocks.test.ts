// When a turn of Claude ends, nothing in it is still open: no message, no text, no thinking and no call without its arguments.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";

const CORPUS = fileURLToPath(new URL("../corpus/", import.meta.url));
const names = readdirSync(CORPUS).filter((name) => existsSync(`${CORPUS}${name}/claude.native.json`));
const OPENS: Partial<Record<AgEvent["type"], string>> = { "message.start": "message", "text.start": "text", "reasoning.start": "reasoning", "tool.start": "arguments" };
const CLOSES: Partial<Record<AgEvent["type"], string>> = { "message.end": "message", "text.end": "text", "reasoning.end": "reasoning", "tool.args.assembled": "arguments", "tool.done": "arguments" };

/** What is open at the end of each turn, by kind, id and turn. */
function leftOpen(events: readonly AgEvent[]): string[] {
  const open = new Map<string, string>();
  const turnOfMessage = new Map<string, string>();
  const left: string[] = [];
  let turn = "";
  for (const e of events) {
    const text = (name: string): string | undefined => {
      const v: unknown = Reflect.get(e, name);
      return typeof v === "string" ? v : undefined;
    };
    const id = text("toolCallId") ?? text("id") ?? "";
    turn = text("turnId") ?? turnOfMessage.get(text("messageId") ?? id) ?? turn;
    if (e.type === "message.start") turnOfMessage.set(id, turn);
    const [opens, closes] = [OPENS[e.type], CLOSES[e.type]];
    if (opens !== undefined) open.set(`${opens} ${id}`, turn);
    if (closes !== undefined) open.delete(`${closes} ${id}`);
    if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") for (const [what, owner] of open) if (owner === text("turnId")) left.push(what);
  }
  return left;
}

describe("the end of a turn of Claude", () => {
  it.each(names)("%s: nothing is left open, also when the stream breaks off anywhere", (name) => {
    const natives = JsonValue.array().parse(JSON.parse(readFileSync(`${CORPUS}${name}/claude.native.json`, "utf8")));
    for (const end of new Set([natives.length, ...Array.from({ length: Math.min(natives.length, 60) }, (_, i) => Math.floor((i * natives.length) / 60))])) {
      const n = createClaudeNormalizer({ invokeId: "open" });
      const left = leftOpen([...natives.slice(0, end).flatMap((native) => n.push(native)), ...n.flush()]);
      // The arguments of a call that broke off stay open: nobody knows the rest of them, and none are made up.
      expect(end === natives.length ? left : left.filter((what) => !what.startsWith("arguments ")), `after ${end}`).toEqual([]);
    }
  });
  it("the check sees an open text", () => {
    expect(leftOpen([{ type: "turn.start", seq: 0, turnId: "t", threadId: "x" }, { type: "text.start", seq: 1, id: "a", turnId: "t" }, { type: "turn.done", seq: 2, turnId: "t" }])).toEqual(["text a"]);
  });
});
