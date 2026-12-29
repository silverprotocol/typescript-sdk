// The task of a subagent goes out twice: in the arguments of the call, and in the message that opens the subagent's
// work. The two must say the same, so that a text left out of one is not still in the other.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";

const CORPUS = fileURLToPath(new URL("../corpus/", import.meta.url));
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, name) => (typeof o === "object" && o !== null ? Reflect.get(o, name) : undefined), v);
const textOf = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => String(at(part, "text") ?? "")).join("") : "");

describe("the task of a subagent, in every recording of Claude", () => {
  it("is the text in the arguments of its call", () => {
    let found = 0;
    for (const name of readdirSync(CORPUS)) {
      const file = `${CORPUS}${name}/claude.native.json`;
      if (!existsSync(file)) continue;
      const natives = JsonValue.array().parse(JSON.parse(readFileSync(file, "utf8")));
      const n = createClaudeNormalizer({ invokeId: "task" });
      const events = [...natives.flatMap((native) => n.push(native)), ...n.flush()];
      const fold = new Reducer();
      for (const e of events) fold.push(e);
      const calls = fold.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-call");
      for (const e of events) {
        const frame: unknown = e.type === "ext.anthropic.frame" ? Reflect.get(e, "frame") : undefined;
        const parent = at(frame, "parent_tool_use_id");
        if (at(frame, "type") !== "user" || typeof parent !== "string") continue;
        const call = calls.find((b) => b.toolCallId === parent);
        expect(textOf(at(frame, "message", "content")), name).toBe(at(call, "input", "prompt"));
        found++;
      }
    }
    expect(found).toBeGreaterThan(1);
  });
});
