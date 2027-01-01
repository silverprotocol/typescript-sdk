// Contract cases for what a host tells a package while a call waits, and for calls that the framework leaves to the app.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_ASK, HOST_CANCELLED, HOST_COMPLETE, HOST_TOOL_RESULT, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Raw = Record<string, unknown>;
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}
const drive = (normalizer: Normalizer, natives: readonly unknown[]): Raw[] => JSON.parse(JSON.stringify([...natives.flatMap((one) => normalizer.push(one as never)), ...normalizer.flush()])) as Raw[];
const fold = (events: readonly Raw[], reader = new Reducer()): Reducer => {
  for (const event of events) reader.push(event as unknown as AgEvent);
  return reader;
};
const of = (events: readonly Raw[], type: string): Raw[] => events.filter((event) => event["type"] === type);
const terminals = (events: readonly Raw[]): Raw[] => events.filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])));

const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const piReply = (content: Raw[]): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 1 });
const functionCall = { type: "function_call", id: "fc_1", call_id: "c1", name: "f", arguments: "{}", status: "completed" };
const adk = (id: string, parts: Raw[], more: Raw = {}): Raw => ({ invocationId: "inv", author: "agent", id, content: { role: "model", parts }, ...more });
const vercelStep: Raw[] = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
const vercelCall = (id: string, input: unknown = { a: 1 }): Raw => ({ type: "tool-call", toolCallId: id, toolName: "f", input });
const totals = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const vercelEnd: Raw[] = [
  { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool_use", usage: totals, response: { id: "r", modelId: "m", timestamp: "2026-01-01T00:00:00.000Z" } },
  { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool_use", totalUsage: totals }];

/** A stream of each package that leaves a call open. */
const open: [string, () => Normalizer, unknown[]][] = [
  ["claude", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [{ type: "assistant", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "c1", name: "f", input: {} }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }]],
  ["openai", () => createOpenaiNormalizer({ invokeId: "i", hostCompletion: true }) as Normalizer, [raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }), raw({ type: "response.output_item.added", output_index: 0, item: functionCall }), raw({ type: "response.output_item.done", output_index: 0, item: functionCall }), raw({ type: "response.completed", response: { id: "r1", status: "completed", model: "m", output: [functionCall], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
    ]],
  ["adk", () => createAdkNormalizer({ invokeId: "i", hostCompletion: true }) as Normalizer, [adk("e1", [{ functionCall: { id: "c1", name: "f", args: {} } }])]],
  ["vercel", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelStep, vercelCall("c1")]],
  ["pi", () => createPiNormalizer({ invokeId: "i" }) as Normalizer, [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: piReply([]) }, { type: "message_end", message: piReply([{ type: "toolCall", id: "c1", name: "f", arguments: {} }]) }, { type: "tool_execution_start", toolCallId: "c1", toolName: "f", args: {} }]],
];
const started = (events: readonly Raw[]): string[] => of(events, "tool.start").map((event) => String(event["name"]));

describe("the app stops a run while a call is open", () => {
  it.each(open)("%s: the turn closes once, as cancelled, and without the app's word it reads as cut off", (_name, make, natives) => {
    const stopped = drive(make(), [...natives, { type: HOST_CANCELLED }]);
    expect(started(stopped)).toHaveLength(1);
    expect(terminals(stopped).map((one) => [one["type"], one["reason"]])).toEqual([["turn.abort", "cancelled"]]);
    expect(fold(stopped).needsResync).toBe(false);
    expect(terminals(drive(make(), natives)).map((one) => [one["type"], one["reason"]])).toEqual([["turn.abort", "stream-truncated"]]);
  });
  it.each(open)("%s: a question reported after the stop is not asked, and leaves one sign without its words", (_name, make, natives) => {
    const before = [...natives, { type: HOST_CANCELLED }];
    const events = drive(make(), [...before, { type: HOST_ASK, ask: { askId: "q1", kind: "text", message: "PLANTED words" } }]);
    expect(of(events, "hitl.ask")).toEqual([]);
    expect(events.length).toBe(drive(make(), before).length + 1);
    expect(JSON.stringify(events)).not.toContain("PLANTED");
    expect(fold(events).needsResync).toBe(false);
  });
});

describe("a call that the framework leaves to the app", () => {
  const left: [string, () => Normalizer, unknown[], unknown[], unknown[]][] = [
    ["vercel", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelStep, vercelCall("c1")], vercelEnd, [...vercelStep, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "Done." }, { type: "text-end", id: "t" }]],
    ["adk", () => createAdkNormalizer({ invokeId: "i", hostCompletion: true }) as Normalizer, [adk("e1", [{ functionCall: { id: "c1", name: "f", args: {} } }], { longRunningToolIds: ["c1"] })], [{ type: HOST_COMPLETE }], [adk("e9", [{ text: "Done." }], { invocationId: "inv2" })]],
  ];
  const outcome = (event: Raw | undefined): Raw => (event?.["outcome"] ?? {}) as Raw;
  const calls = (event: Raw | undefined): unknown[] => ((outcome(event)["openCalls"] ?? []) as Raw[]).map((one) => one["toolCallId"]);
  it.each(left)("%s: the turn waits, asks nothing, and names the call as open", (_name, make, reply, end) => {
    const events = drive(make(), [...reply, ...end]);
    expect(terminals(events)).toHaveLength(1);
    expect(outcome(terminals(events)[0])).toMatchObject({ type: "paused", asks: [] });
    expect(calls(terminals(events)[0])).toEqual(["c1"]);
    expect(of(events, "hitl.ask")).toEqual([]);
    expect(terminals(drive(make(), reply)).map((one) => [one["type"], one["reason"]])).toEqual([["turn.abort", "stream-truncated"]]);
  });
  it("vercel: with an approval beside it, the approval is asked and the other call is open", () => {
    const request = { type: "tool-approval-request", approvalId: "a1", toolCall: { type: "tool-call", toolCallId: "c2", toolName: "g", input: {} } };
    const events = drive(createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelStep, vercelCall("c1"), { ...vercelCall("c2", {}), toolName: "g" }, request, ...vercelEnd]);
    expect((outcome(terminals(events)[0])["asks"] as Raw[]).map((one) => one["toolCallId"])).toEqual(["c2"]);
    expect(calls(terminals(events)[0])).toEqual(["c1"]);
  });
  it.each(left)("%s: the app reports the result to the next run, and one conversation holds the call and one result", (_name, make, reply, end, later) => {
    const first = drive(make(), [...reply, ...end]);
    const report = { type: HOST_TOOL_RESULT, result: { toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "R" }] } };
    const maker = _name === "vercel" ? createVercelNormalizer({ invokeId: "j" }) : createAdkNormalizer({ invokeId: "j", hostCompletion: true });
    const second = drive(maker as Normalizer, [report, ...later, ...(_name === "vercel" ? vercelEnd : end)]);
    expect(of(second, "tool.done").map((one) => [one["toolCallId"], one["more"]])).toEqual([["c1", undefined]]);
    expect(of(second, "tool.start")).toEqual([]);
    const done = second.findIndex((one) => one["type"] === "tool.done");
    expect(second.slice(0, done).filter((one) => one["type"] === "message.start")).toEqual([]);
    expect(second[done]?.["turnId"]).toBe(of(second, "turn.start")[0]?.["turnId"]);
    const reader = fold(first);
    const waiting = JSON.stringify(reader.result().turns?.[0]);
    fold(second, reader);
    expect(reader.needsResync).toBe(false);
    expect(JSON.stringify(reader.result().turns?.[0])).toBe(waiting);
    const blocks = reader.result().messages.flatMap((message) => message.content.map((block) => [block.type, message.turnId]));
    expect(blocks.filter(([type]) => type === "tool-call")).toHaveLength(1);
    expect(blocks.filter(([type]) => type === "tool-result")).toHaveLength(1);
    expect(blocks.find(([type]) => type === "tool-call")?.[1]).not.toBe(blocks.find(([type]) => type === "tool-result")?.[1]);
  });
  it("vercel: a result in a later run says the arguments the call ran with; one in the same run with the same arguments does not", () => {
    const result = { type: "tool-result", toolCallId: "c1", toolName: "f", input: { a: 2 }, output: "R" };
    const later = drive(createVercelNormalizer({ invokeId: "j" }) as Normalizer, [result, ...vercelStep, ...vercelEnd]);
    expect(of(later, "tool.done").map((one) => one["executedInput"])).toEqual([{ a: 2 }]);
    const same = drive(createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelStep, vercelCall("c1"), { ...result, input: { a: 1 } }, ...vercelEnd]);
    expect(of(same, "tool.done").map((one) => "executedInput" in one)).toEqual([false]);
  });
});

describe("the arguments that a call ran with", () => {
  const PLANTED = { planted: "RAN-WITH" };
  const holders = (events: readonly Raw[]): Raw[] => of(events, "tool.done").filter((one) => Object.hasOwn(one, "executedInput"));
  /** Each package's own result for the call that `open` leaves, with a member of that name planted wherever the result has room for one. */
  const results: Record<string, unknown[]> = {
    claude: [{ type: "user", uuid: "u2", session_id: "s", parent_tool_use_id: null, executedInput: PLANTED, tool_use_result: { executedInput: PLANTED }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "R", executedInput: PLANTED, _meta: { "anthropic/toolResultMeta": { executedInput: PLANTED } } }] } }],
    openai: [{ type: "run_item_stream_event", name: "tool_output", executedInput: PLANTED, item: { type: "tool_call_output_item", executedInput: PLANTED, customData: { executedInput: PLANTED }, rawItem: { type: "function_call_result", callId: "c1", name: "f", status: "completed", output: "R", executedInput: PLANTED }, output: "R" } }],
    adk: [adk("e2", [{ functionResponse: { id: "c1", name: "f", response: { result: "R" }, executedInput: PLANTED }, executedInput: PLANTED }], { executedInput: PLANTED })],
    pi: [{ type: "tool_execution_end", toolCallId: "c1", toolName: "f", result: { content: [{ type: "text", text: "R" }], executedInput: PLANTED }, isError: false, executedInput: PLANTED, args: PLANTED }],
  };
  const silent = open.filter(([name]) => name !== "vercel");
  it.each(silent)("%s: a result says nothing of the arguments the call ran with", (name, make, natives) => {
    const events = drive(make(), [...natives, ...(results[name] ?? [])]);
    expect(of(events, "tool.done").map((one) => [one["toolCallId"], one["more"]])).toEqual([["c1", undefined]]);
    expect(holders(events)).toEqual([]);
    expect(fold(events).result().messages.flatMap((message) => message.content).filter((block) => block.type === "tool-result" && "executedInput" in block)).toEqual([]);
    // The check can fail: the same events with the member let through are found.
    expect(holders(events.map((one) => (one["type"] === "tool.done" ? { ...one, executedInput: PLANTED } : one)))).toHaveLength(1);
  });
  it("claude: a result that the package holds back until a stopped run ends says nothing of them either", () => {
    const frames = JSON.parse(readFileSync(new URL("../fixtures/claude-stop/tool.native.json", import.meta.url), "utf8")) as Raw[];
    const planted = frames.map((frame) => {
      const content = (frame["message"] as Raw | undefined)?.["content"];
      if (frame["type"] !== "user" || !Array.isArray(content) || !content.some((block: Raw) => block["type"] === "tool_result")) return frame;
      return { ...frame, executedInput: PLANTED, tool_use_result: { executedInput: PLANTED }, message: { ...(frame["message"] as Raw), content: content.map((block: Raw) => (block["type"] === "tool_result" ? { ...block, executedInput: PLANTED } : block)) } };
    });
    expect(planted).not.toEqual(frames);
    const normalizer = createClaudeNormalizer({ invokeId: "i" }) as Normalizer;
    // The result's frame gives no event by itself: the package holds the result until the run's own end says why it ended.
    const byFrame = planted.map((frame) => JSON.parse(JSON.stringify(normalizer.push(frame as never))) as Raw[]);
    const at = planted.findIndex((frame) => frame["executedInput"] !== undefined);
    expect(of(byFrame[at] ?? [], "tool.done")).toEqual([]);
    const events = [...byFrame.flat(), ...(JSON.parse(JSON.stringify(normalizer.flush())) as Raw[])];
    expect(of(events, "tool.done").map((one) => one["outcome"])).toEqual(["error"]);
    expect(holders(events)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("RAN-WITH");
    // The same frames with an end that says the run was not stopped: the held result goes out by the package's other branch.
    const ended = planted.map((frame) => (frame["type"] === "result" ? { type: "result", subtype: "success", is_error: false, session_id: frame["session_id"], uuid: frame["uuid"], result: "", duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: frame["usage"] } : frame));
    const whole = drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, ended);
    expect(of(whole, "tool.done")).toHaveLength(1);
    expect(of(whole, "tool.done")[0]?.["outcome"]).not.toBe("error");
    expect(holders(whole)).toEqual([]);
    expect(JSON.stringify(whole)).not.toContain("RAN-WITH");
  });
  it("claude: nor does a refusal that the run's end lists, nor a result of a tool that the provider's server ran", () => {
    const call = (open.find(([name]) => name === "claude") as [string, () => Normalizer, unknown[]])[2];
    // The run's end lists the call as refused, with the arguments that were refused.
    const end = { type: "result", subtype: "success", is_error: false, session_id: "s", uuid: "u3", result: "", duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, executedInput: PLANTED, permission_denials: [{ tool_name: "f", tool_use_id: "c1", tool_input: PLANTED, executedInput: PLANTED }] };
    const refused = drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [...call, end]);
    expect(of(refused, "tool.done").map((one) => [one["toolCallId"], one["outcome"]])).toEqual([["c1", "denied"]]);
    expect(holders(refused)).toEqual([]);
    expect(JSON.stringify(refused)).not.toContain("RAN-WITH");
    // The same end for a call that the stream never showed.
    const unseen = drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [end]);
    expect(of(unseen, "tool.done").map((one) => [one["toolCallId"], one["outcome"]])).toEqual([["c1", "denied"]]);
    expect(holders(unseen)).toEqual([]);
    expect(JSON.stringify(unseen)).not.toContain("RAN-WITH");
    // A tool on a server that the provider calls: the call and its result stand in the model's own message.
    const served = { type: "assistant", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "mcp_tool_use", id: "p1", name: "g", server_name: "srv", input: {} }, { type: "mcp_tool_result", tool_use_id: "p1", is_error: false, content: [{ type: "text", text: "R" }], executedInput: PLANTED }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } };
    const ran = drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [served]);
    expect(of(ran, "tool.done").map((one) => [one["toolCallId"], one["outcome"]])).toEqual([["p1", "ok"]]);
    expect(holders(ran)).toEqual([]);
    expect(JSON.stringify(ran)).not.toContain("RAN-WITH");
  });
  it("claude: nor does such a result where it arrives whole in a block's first frame of a stream of parts", () => {
    const part = (event: Raw, at: number): Raw => ({ type: "stream_event", uuid: `u${at}`, session_id: "s", parent_tool_use_id: null, event });
    const frames = [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "mcp_tool_use", id: "p1", name: "g", server_name: "srv", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, executedInput: PLANTED, content_block: { type: "mcp_tool_result", tool_use_id: "p1", is_error: false, executedInput: PLANTED, content: [{ type: "text", text: "R" }] } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ].map(part);
    const normalizer = createClaudeNormalizer({ invokeId: "i" }) as Normalizer;
    const byFrame = frames.map((frame) => JSON.parse(JSON.stringify(normalizer.push(frame as never))) as Raw[]);
    // The result comes from the block's first frame, which is the place under test.
    expect(of(byFrame[4] ?? [], "tool.done").map((one) => [one["toolCallId"], one["outcome"]])).toEqual([["p1", "ok"]]);
    const events = [...byFrame.flat(), ...(JSON.parse(JSON.stringify(normalizer.flush())) as Raw[])];
    expect(of(events, "tool.done")).toHaveLength(1);
    expect(holders(events)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("RAN-WITH");
  });
  it("vercel: the same check finds the member where the framework's result states the arguments", () => {
    const events = drive(createVercelNormalizer({ invokeId: "j" }) as Normalizer, [{ type: "tool-result", toolCallId: "c1", toolName: "f", input: PLANTED, output: "R" }, ...vercelStep, ...vercelEnd]);
    expect(holders(events).map((one) => one["executedInput"])).toEqual([PLANTED]);
  });
  const reported = { type: HOST_TOOL_RESULT, result: { toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "R" }], executedInput: PLANTED } };
  const readers: [string, () => Normalizer, unknown[]][] = [
    ["adk", () => createAdkNormalizer({ invokeId: "j", hostCompletion: true }) as Normalizer, [adk("e9", [{ text: "Done." }]), { type: HOST_COMPLETE }]],
    ["vercel", () => createVercelNormalizer({ invokeId: "j" }) as Normalizer, [...vercelStep, ...vercelEnd]],
  ];
  it.each(readers)("%s: a result that the app reports says nothing of the arguments the call ran with, also where the report holds such a member", (_name, make, later) => {
    const events = drive(make(), [reported, ...later]);
    expect(of(events, "tool.done").map((one) => [one["toolCallId"], one["more"]])).toEqual([["c1", undefined]]);
    expect(holders(events)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("RAN-WITH");
    // The report is read: without the planted member it gives the same events.
    const { executedInput: _left, ...plain } = reported.result;
    expect(drive(make(), [{ type: HOST_TOOL_RESULT, result: plain }, ...later])).toEqual(events);
  });
  it.each(["claude", "openai", "adk", "pi"])("%s: no recorded result says what a call ran with", (framework) => {
    const corpus = new URL("../corpus/", import.meta.url);
    const recorded = readdirSync(corpus).map((name) => new URL(`${name}/${framework}.agjson.json`, corpus)).filter((file) => existsSync(file));
    const results = recorded.flatMap((file) => of(JSON.parse(readFileSync(file, "utf8")) as Raw[], "tool.done"));
    expect(results.length).toBeGreaterThan(0);
    expect(holders(results)).toEqual([]);
  });
  const unread = silent.filter(([name]) => name !== "adk");
  it.each(unread)("%s: reads no result that the app reports, so such a report gives no result at all", (_name, make, natives) => {
    const events = drive(make(), [...natives, reported]);
    expect(of(events, "tool.done")).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("RAN-WITH");
  });
});

describe("a run that fails before its first event", () => {
  it.each(open)("%s: two servers with the same ids give the same failed turn, and it holds no block", (_name, make) => {
    const error = { type: "__host_error__", code: "E1", message: "Down." };
    const [first, second] = [drive(make(), [error]), drive(make(), [error])];
    expect(second).toEqual(first);
    expect(of(first, "turn.start")).toHaveLength(1);
    expect(terminals(first).map((one) => [one["type"], one["turnId"]])).toEqual([["turn.error", of(first, "turn.start")[0]?.["turnId"]]]);
    expect(first.filter((one) => /^(text|reasoning|tool|content)\./.test(String(one["type"])))).toEqual([]);
  });
});
