import { describe, expect, it } from "vitest";
import type { JsonValue } from "./agjson.js";
import { HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_DENIED, HOST_ERROR, HOST_STARTED, HOST_TOOL_RESULT, readHostReport } from "./host-report.js";

const ask = { askId: "q", kind: "approval", toolCallId: "c" };

describe("what a host reports", () => {
  it.each<JsonValue>([
    { type: HOST_COMPLETE },
    { type: HOST_COMPLETE, result: { a: [1, null] } },
    { type: HOST_COMPLETE, result: null },
    { type: HOST_CANCELLED },
    { type: HOST_ASK, ask },
    { type: HOST_ASK, ask, ofMainAgent: true },
    { type: HOST_ASK_END, askId: "q" },
    { type: HOST_TOOL_RESULT, result: { toolCallId: "c", content: [{ type: "text", text: "done" }], outcome: "ok", structuredContent: { a: 1 } } },
    { type: HOST_DENIED, toolCallId: "c" },
    { type: HOST_STARTED, toolCallId: "c" },
  ])("%j is read", (report) => {
    expect(readHostReport(report)).toEqual(report);
  });
  it.each<JsonValue>([{ type: HOST_ASK }, { type: HOST_ASK, ask: { ...ask, kind: "zz" } }, { type: HOST_ASK_END }, { type: HOST_TOOL_RESULT }, { type: HOST_TOOL_RESULT, result: { toolCallId: "c" } }, { type: HOST_TOOL_RESULT, result: { toolCallId: "c", content: [], outcome: "zz" } }, { type: HOST_DENIED, toolCallId: 1 }, { type: HOST_STARTED }])("%j is malformed", (report) => {
    expect(readHostReport(report)).toBe("malformed");
  });
  it.each<JsonValue>([null, 1, "x", [], {}, { type: "message" }, { type: HOST_ERROR, message: "x" }])("%j is none", (native) => {
    expect(readHostReport(native)).toBeUndefined();
  });
  it("anything but `true` says nothing of who asks, and the question counts", () => {
    for (const ofMainAgent of [false, "true", 1, null, {}]) expect(readHostReport({ type: HOST_ASK, ask, ofMainAgent })).toEqual({ type: HOST_ASK, ask });
  });
  it("a member nobody defined doesn't come along", () => {
    expect(readHostReport({ type: HOST_CANCELLED, reason: "secret" })).toEqual({ type: HOST_CANCELLED });
  });
});

it("a result with a block that this version doesn't know keeps the rest, and says what was left out", () => {
  const text = { type: "text", text: "done" };
  const later = { type: "hologram", url: "x" };
  const nested = { type: "tool-result", toolCallId: "n", content: [text, later] };
  const result = { toolCallId: "c", outcome: "ok", content: [text, later, nested] };
  expect(readHostReport({ type: HOST_TOOL_RESULT, result })).toMatchObject({
    result: { toolCallId: "c", outcome: "ok", content: [text, { ...nested, content: [text] }] },
    omitted: [{ path: ["result", "content", 1], ignoredType: "hologram", raw: later }, { path: ["result", "content", 2, "content", 1], ignoredType: "hologram", raw: later }],
  });
  expect(readHostReport({ type: HOST_TOOL_RESULT, result: { ...result, content: [text] } })).not.toHaveProperty("omitted");
  expect(readHostReport({ type: HOST_TOOL_RESULT, result: { ...result, outcome: "zz" } })).toBe("malformed");
});
