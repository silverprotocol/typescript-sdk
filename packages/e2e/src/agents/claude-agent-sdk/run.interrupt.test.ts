// The client Stop capture behind `CaptureRunInput.interruptOn`: the frame
// predicate that decides when interrupt() is sent, the refusal to start a
// delta trigger without stream_event frames, and the one error accepted after
// an interrupted turn's result. Exercised WITHOUT the SDK.
import { describe, expect, it } from "vitest";
import { isExpectedStopExit, isInterruptTrigger, runClaudeCapture } from "./run.js";

const envelope = { parent_tool_use_id: null, uuid: "00000000-0000-4000-8000-000000000001", session_id: "sess_fixture" };
const delta = (d: Record<string, unknown>): unknown => ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: d }, ...envelope });

const textDelta = delta({ type: "text_delta", text: "Hel" });
const thinkingDelta = delta({ type: "thinking_delta", thinking: "Let me" });
const jsonDelta = delta({ type: "input_json_delta", partial_json: "{\"a\"" });
const blockStop: unknown = { type: "stream_event", event: { type: "content_block_stop", index: 0 }, ...envelope };

const assistantFrame = (content: unknown[], parent: string | null): unknown => ({
  type: "assistant",
  message: { id: "msg_fixture", type: "message", role: "assistant", content },
  parent_tool_use_id: parent,
  uuid: "00000000-0000-4000-8000-000000000002",
  session_id: "sess_fixture",
});
const toolUse = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 8" } };
const toolUseTop = assistantFrame([toolUse], null);
const toolUseNested = assistantFrame([toolUse], "toolu_parent");
const textOnly = assistantFrame([{ type: "text", text: "hi" }], null);

describe("interruptOn — the client Stop capture", () => {
  it("text_delta / thinking_delta: true only for that stream_event delta", () => {
    expect(isInterruptTrigger(textDelta, "text_delta")).toBe(true);
    expect(isInterruptTrigger(thinkingDelta, "text_delta")).toBe(false);
    expect(isInterruptTrigger(thinkingDelta, "thinking_delta")).toBe(true);
    expect(isInterruptTrigger(textDelta, "thinking_delta")).toBe(false);
    for (const t of ["text_delta", "thinking_delta"] as const) {
      expect(isInterruptTrigger(jsonDelta, t)).toBe(false);
      expect(isInterruptTrigger(blockStop, t)).toBe(false);
    }
  });

  it("tool_use: true only for a top-level assistant frame holding a tool_use block", () => {
    expect(isInterruptTrigger(toolUseTop, "tool_use")).toBe(true);
    expect(isInterruptTrigger(toolUseNested, "tool_use")).toBe(false);
    expect(isInterruptTrigger(textOnly, "tool_use")).toBe(false);
    expect(isInterruptTrigger(textDelta, "tool_use")).toBe(false);
  });

  it("subagent_frame: true for any frame with a string parent_tool_use_id, false for top-level frames", () => {
    expect(isInterruptTrigger(toolUseNested, "subagent_frame")).toBe(true);
    expect(isInterruptTrigger({ ...envelope, type: "stream_event", event: { type: "message_stop" }, parent_tool_use_id: "toolu_parent" }, "subagent_frame")).toBe(true);
    expect(isInterruptTrigger(toolUseTop, "subagent_frame")).toBe(false);
    expect(isInterruptTrigger(textDelta, "subagent_frame")).toBe(false);
    expect(isInterruptTrigger({ type: "system", subtype: "init" }, "subagent_frame")).toBe(false);
  });

  it("a delta trigger refuses to start without includePartialMessages, before any query() runs", async () => {
    for (const t of ["text_delta", "thinking_delta"] as const) {
      const run = runClaudeCapture({ prompt: "hi", mcpServers: {}, allowedTools: [], apiKey: "sk-test-not-used", interruptOn: t });
      await expect(run[Symbol.asyncIterator]().next()).rejects.toThrow(/needs includePartialMessages: true/);
    }
  });

  it("isExpectedStopExit: only the exit-1 report, and only after the interrupted turn's result", () => {
    const exit1 = new Error("Claude Code process exited with code 1");
    expect(isExpectedStopExit(exit1, true)).toBe(true);
    expect(isExpectedStopExit(exit1, false)).toBe(false);
    expect(isExpectedStopExit(new Error("Claude Code process exited with code 12"), true)).toBe(false);
    expect(isExpectedStopExit(new Error("Query closed before response received"), true)).toBe(false);
    expect(isExpectedStopExit("exited with code 1", true)).toBe(false);
  });
});
