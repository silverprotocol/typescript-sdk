/** The option `toolView`: which calls and results of the SDK's stream get the app's view. */
import { expect, it } from "vitest";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: JsonValue): JsonValue => ({ type: "run_item_stream_event", name, item: { rawItem } });
const result = (callId: string): JsonValue => item("tool_output", { type: "function_call_result", callId, name: "weather", status: "completed", output: "R" });
const call: JsonValue[] = [
  raw({ type: "response.created", response: { id: "r" } }),
  raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "weather", arguments: "" } }),
  raw({ type: "response.completed", response: { id: "r", output: [] } }),
];
const hosted = item("tool_called", { type: "hosted_tool_call", id: "h", name: "map", status: "completed", output: "R", providerData: { type: "mcp_call", id: "h", name: "map", server_label: "geo" } });

function run(natives: JsonValue[]) {
  const asked: unknown[] = [];
  const n = createOpenaiNormalizer({ invokeId: "i", toolView: (name, server) => (asked.push([name, server]), { resourceUri: `ui://${server ?? "own"}/${name}` }) });
  const events: AgEvent[] = [...natives.flatMap((native) => n.push(native)), ...n.flush()];
  return { asked, views: events.flatMap((e) => (e.type === "tool.start" || e.type === "tool.done" ? [[e.type, e.toolCallId, Object(e.toolMetadata)["agjson/view"]]] : [])) };
}

it("a call and its result, asked once", () => {
  const view = { resourceUri: "ui://own/weather" };
  expect(run([...call, result("c")])).toEqual({ asked: [["weather", undefined]], views: [["tool.start", "c", view], ["tool.done", "c", view]] });
});

it("a hosted tool, with its server", () => {
  const view = { resourceUri: "ui://geo/map" };
  expect(run([hosted])).toEqual({ asked: [["map", "geo"]], views: [["tool.start", "h", view], ["tool.done", "h", view]] });
});

it("a result whose call was in an earlier run, also one without an id", () => {
  for (const id of ["c", ""]) expect(run([result(id)]).views).toMatchObject([["tool.done", expect.any(String), { resourceUri: "ui://own/weather" }]]);
});

it("without the option, and for a result that names no tool, there is none", () => {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  expect(JSON.stringify([...call, result("c")].flatMap((native) => n.push(native)))).not.toContain("agjson/view");
  expect(run([item("tool_output", { type: "shell_call_output", callId: "s", output: [] })])).toMatchObject({ asked: [], views: [["tool.done", "s", undefined]] });
});
