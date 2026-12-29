// The app's word on which view belongs to a tool stands on the call and on its result.
import { AgEvent, type JsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeNormalizerOptions, createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const frame = (type: string, uuid: string, more: Json): Json => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const usage = { input_tokens: 1, output_tokens: 1 };
const init = frame("system", "i1", { subtype: "init", mcp_servers: [{ name: "my weather", status: "connected" }], tools: [] });
const call = (id: string, name: string): Json => frame("assistant", `u-${id}`, { message: { id: `m-${id}`, type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name, input: {} }], stop_reason: null, usage } });
const answer = (id: string): Json => frame("user", `a-${id}`, { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "21" }] } });
const WEATHER = "mcp__my_weather__get";

function run(frames: readonly Json[], options: ClaudeNormalizerOptions) {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  const evs = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  return evs;
}
const viewsOf = (evs: readonly AgEvent[]) => evs.flatMap((e) => (e.type === "tool.start" || e.type === "tool.done" ? [[e.type, Reflect.get(e, "toolMetadata")]] : []));

describe("the option toolView", () => {
  it("is asked with Claude Code's name of the tool and the server's own, and its answer is on the call and the result", () => {
    const asked: unknown[] = [];
    const toolView = (tool: string, server: string | undefined) => {
      asked.push([tool, server]);
      return tool === WEATHER ? { resourceUri: "ui://weather/card" } : undefined;
    };
    const metadata = { "agjson/view": { resourceUri: "ui://weather/card" } };
    expect(viewsOf(run([init, call("t1", WEATHER), answer("t1"), call("t2", "Bash"), answer("t2")], { toolView }))).toEqual([
      ["tool.start", metadata], ["tool.done", metadata], ["tool.start", undefined], ["tool.done", undefined],
    ]);
    expect(asked).toEqual([[WEATHER, "my weather"], ["Bash", undefined]]);
  });
  it("without it nothing changes, and a result alone has no view", () => {
    const frames = [init, call("t1", WEATHER), answer("t1")];
    expect(run(frames, { toolView: () => undefined })).toEqual(run(frames, {}));
    expect(viewsOf(run([answer("t9")], { toolView: () => ({ resourceUri: "ui://x" }) }))).toEqual([["tool.done", undefined]]);
  });
  it("must be a function", () => {
    // @ts-expect-error the types take a function only
    expect(() => createClaudeNormalizer({ toolView: "ui://x" })).toThrow(UnsupportedOptionError);
  });
});
