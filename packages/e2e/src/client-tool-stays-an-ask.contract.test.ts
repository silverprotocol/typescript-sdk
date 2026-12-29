// Contract cases of §10 item 122 (e): a request for a call keeps its ask as long as the host has not named that very call
// as one its client runs. Neither package has a means of naming a call.
import { createClaudeInput, createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import type { AgEvent } from "@silverprotocol/core";
import { Agent, run, setTracingDisabled, tool } from "@openai/agents";
import { clientTool, createOpenaiInput, createOpenaiNormalizer, type OpenaiFunctionTool } from "@silverprotocol/openai-agents";
import { describe, expect, it } from "vitest";
import { z } from "zod";

type Raw = Record<string, unknown>;
const usage = { input_tokens: 1, output_tokens: 1 };
/** What each framework streams when it asks for a call of a tool and stops. */
const claude = (tool: string, id = "c1"): Raw[] => {
  const call = { id, name: tool, input: { a: 1 } };
  const frame = { uuid: "u", session_id: "s", parent_tool_use_id: null };
  return [
    { ...frame, type: "assistant", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", ...call }], stop_reason: null, usage } },
    { ...frame, type: "result", subtype: "success", is_error: false, result: "", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: call, usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] },
  ];
};
const openai = (tool: string, id = "c1"): Raw[] => {
  const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const wire = { type: "function_call", id: "f1", call_id: id, name: tool, arguments: '{"a":1}', status: "completed" };
  const rawItem = { type: "function_call", id: "f1", callId: id, name: tool, arguments: '{"a":1}', status: "completed" };
  return [
    raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }),
    raw({ type: "response.output_item.added", output_index: 0, item: { ...wire, arguments: "" } }), raw({ type: "response.output_item.done", output_index: 0, item: wire }),
    raw({ type: "response.completed", response: { id: "r1", status: "completed", model: "m", output: [wire], usage: { ...usage, total_tokens: 2 } } }),
    { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem, toolName: tool } }, { type: "__host_complete__" },
  ];
};
const packages: [string, () => { push(native: never): AgEvent[]; flush(): AgEvent[] }, (tool: string, id?: string) => Raw[]][] = [
  ["claude", () => createClaudeNormalizer({ invokeId: "i" }), claude],
  ["openai", () => createOpenaiNormalizer({ invokeId: "i", hostCompletion: true }), openai],
];

const seen = (events: readonly AgEvent[]): Raw => {
  const all = JSON.parse(JSON.stringify(events)) as Raw[];
  const close = all.find(({ type }) => type === "turn.done")?.["outcome"] as Raw;
  return { asked: all.filter(({ type }) => type === "hitl.ask").map((one) => [one["kind"], one["toolCallId"]]), close: close["type"], names: (close["asks"] as Raw[]).map((one) => one["toolCallId"]), openCalls: close["openCalls"] };
};
const ASKED = { asked: [["approval", "c1"]], close: "paused", names: ["c1"], openCalls: undefined };

describe("a call that the host has not named as its client's", () => {
  for (const [name, make, natives] of packages) it.each(["pick_file", "constructor", "toString", "__proto__"])(`${name}: a request for the tool %s is asked, and the paused close lists no open call`, (called) => {
    const normalizer = make();
    expect(seen([...natives(called).flatMap((one) => normalizer.push(one as never)), ...normalizer.flush()])).toEqual(ASKED);
    // The same word as the id of the call.
    const other = make();
    expect(seen([...natives("pick_file", called).flatMap((one) => other.push(one as never)), ...other.flush()])).toEqual({ ...ASKED, asked: [["approval", called]], names: [called] });
  });
  it("claude: also where the app has named the tool as its client's", () => {
    const input = createClaudeInput({ clientTools: ["pick_file"] });
    const normalizer = createClaudeNormalizer({ invokeId: "i" });
    expect(seen([...claude("pick_file").flatMap((one) => normalizer.push(one as never)), ...normalizer.flush()])).toEqual(ASKED);
    // The converter knows it: the open question is the client's to settle, with a result.
    expect(input.openAsks({ type: "parked", sessionId: "s", inputIds: ["in1"], call: { id: "c1", name: "pick_file", input: { a: 1 } } })).toMatchObject([{ runBy: "client", ask: { kind: "approval", toolCallId: "c1" } }]);
  });
  it("openai: also where the app has named the tool as its client's, with the real SDK", async () => {
    setTracingDisabled(true);
    const model = {
      getResponse: () => Promise.reject(new Error("the run streams")),
      async *getStreamedResponse() {
        yield { type: "response_started" };
        yield { type: "response_done", response: { id: "r1", output: [{ type: "function_call", id: "f1", callId: "c1", name: "pick_file", arguments: "{}", status: "completed" }], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } };
      },
    };
    const pick = clientTool(tool({ name: "pick_file", description: "d", parameters: z.object({}), needsApproval: true, execute: () => "never" }) as unknown as OpenaiFunctionTool);
    const stream = await run(new Agent({ name: "A", model: model as never, tools: [pick as never] }), "x", { stream: true });
    const normalizer = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const events: AgEvent[] = [];
    for await (const event of stream) events.push(...normalizer.push(event as never));
    await stream.completed;
    events.push(...normalizer.push({ type: "__host_complete__" }), ...normalizer.flush());
    expect(seen(events)).toEqual(ASKED);
    expect(createOpenaiInput().openAsks(stream.state)).toMatchObject([{ runBy: "client", ask: { kind: "approval", toolCallId: "c1" } }]);
  });
});
