// Contract cases for single packages: the sign of a failed result, a close that was held back, the step limit, what a package
// loads, and where a person's message can stand.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_COMPLETE, Reducer } from "@silverprotocol/core";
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
const fold = (events: readonly Raw[]): Reducer => {
  const reader = new Reducer();
  for (const event of events) reader.push(event as unknown as AgEvent);
  return reader;
};
const terminals = (events: readonly Raw[]): Raw[] => events.filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])));
const results = (events: readonly Raw[]): unknown[] => events.filter((event) => event["type"] === "tool.done").map((event) => [event["toolCallId"], event["outcome"], event["isError"] === true]);

describe("what a package loads", () => {
  it.each(["claude-agent-sdk", "openai-agents", "google-adk", "vercel-ai", "pi"])("%s: its entry module and all that it loads import core and the package's own files only", (name) => {
    const folder = new URL(`../../${name}/src/`, import.meta.url);
    const open = ["index.ts"];
    const read = new Set<string>();
    const foreign: string[] = [];
    for (let file = open.pop(); file !== undefined; file = open.pop()) {
      if (read.has(file)) continue;
      read.add(file);
      const source = readFileSync(new URL(file, folder), "utf8");
      // A statement that names types only is gone at run time.
      for (const [, names = "", from = ""] of source.matchAll(/^(?:import|export)\s+(?!type\b)([^;]*?)\s*from\s+"([^"]+)";/gm)) {
        if (/^\{(?:\s*type\s+[^,}]+,?)+\s*\}$/.test(names)) continue;
        if (from.startsWith("./")) open.push(from.slice(2).replace(/\.js$/, ".ts"));
        else if (from !== "@silverprotocol/core") foreign.push(`${file}: ${from}`);
      }
      for (const [, from = ""] of source.matchAll(/^import\s+"([^"]+)";/gm)) foreign.push(`${file}: ${from}`);
    }
    expect(read.size).toBeGreaterThan(1);
    expect(foreign).toEqual([]);
  });
});

const usage = { input_tokens: 1, output_tokens: 1 };
const claudeFrame = (type: string, uuid: string, more: Raw): Raw => ({ type, uuid, session_id: "s", parent_tool_use_id: null, ...more });
const claudeReply = (id: string, content: Raw[]): Raw => claudeFrame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage } });
const claudeEnd = claudeFrame("result", "r", { subtype: "success", is_error: false, result: "Done.", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const openaiCall = { type: "function_call", id: "fc_1", call_id: "c1", name: "f", arguments: "{}", status: "completed" };
const openaiReply = (id: string, output: Raw[], more: Raw = {}, type = "response.completed"): Raw[] => [
  raw({ type: "response.created", response: { id, status: "in_progress", model: "m", output: [] } }),
  ...output.filter((item) => item["type"] === "function_call").flatMap((item, at) => [raw({ type: "response.output_item.added", output_index: at, item: { ...item, arguments: "" } }), raw({ type: "response.output_item.done", output_index: at, item })]),
  raw({ type, response: { id, status: "completed", model: "m", output, usage: { ...usage, total_tokens: 2 }, ...more } })];
const openaiText = (text: string): Raw => ({ type: "message", id: `msg_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const openaiResult = (more: Raw, item: Raw = {}): Raw => ({ type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "f", callId: "c1", status: "completed", output: "R" }, output: "R", ...item }, ...more });
const adkEvent = (id: string, parts: Raw[], more: Raw = {}): Raw => ({ invocationId: "inv", author: "agent", id, content: { role: "model", parts }, ...more });
const adkCall = adkEvent("e1", [{ functionCall: { id: "c1", name: "f", args: {} } }]);
const adkResult = (response: Raw): Raw => ({ ...adkEvent("e2", []), content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "f", response } }] } });
const vercelStart: Raw[] = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", toolCallId: "c1", toolName: "f", input: {} }];
const piUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const piReply = (content: Raw[], stopReason = "toolUse"): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: piUsage, stopReason, timestamp: 1 });
const piCall = { type: "toolCall", id: "c1", name: "f", arguments: {} };
const piResult = (text: string, isError: boolean): Raw[] => {
  const result = { content: [{ type: "text", text }] };
  const message = { role: "toolResult", toolCallId: "c1", toolName: "f", ...result, isError, timestamp: 1 };
  return [{ type: "tool_execution_start", toolCallId: "c1", toolName: "f", args: {} }, { type: "tool_execution_end", toolCallId: "c1", toolName: "f", result, isError, durationMs: 1 }, { type: "message_start", message }, { type: "message_end", message }];
};
const piStart: Raw[] = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: piReply([]) }, { type: "message_end", message: piReply([piCall]) }];

describe("a failed result", () => {
  type Case = [string, () => Normalizer, (failed: boolean) => unknown[], unknown[]];
  const cases: Case[] = [
    ["claude", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer,
      (failed) => [claudeReply("m1", [{ type: "tool_use", id: "c1", name: "f", input: {} }]), claudeFrame("user", "a", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "R", ...(failed ? { is_error: true } : {}) }] } })],
      [claudeReply("m1", [{ type: "tool_use", id: "c1", name: "f", input: {} }]), claudeFrame("user", "a", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: '{"isError":true}' }] } })]],
    ["openai", () => createOpenaiNormalizer({ invokeId: "i" }) as Normalizer,
      (failed) => [...openaiReply("r1", [openaiCall]), openaiResult({}, failed ? { customData: { isError: true } } : {})],
      [...openaiReply("r1", [openaiCall]), openaiResult({}, { rawItem: { type: "function_call_result", name: "f", callId: "c1", status: "completed", output: '{"isError":true}' }, output: { isError: true } })]],
    ["adk", () => createAdkNormalizer({ invokeId: "i" }) as Normalizer, (failed) => [adkCall, adkResult(failed ? { error: "Broken." } : { result: "R" })], [adkCall, adkResult({ result: { failed: true, note: "error" } })]],
    ["vercel", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer,
      (failed) => [...vercelStart, failed ? { type: "tool-error", toolCallId: "c1", toolName: "f", input: {}, error: new Error("Broken.") } : { type: "tool-result", toolCallId: "c1", toolName: "f", input: {}, output: "R" }],
      [...vercelStart, { type: "tool-result", toolCallId: "c1", toolName: "f", input: {}, output: { note: "isError: true" } }]],
    ["pi", () => createPiNormalizer({ invokeId: "i" }) as Normalizer, (failed) => [...piStart, ...piResult("R", failed)], [...piStart, ...piResult('{"isError":true}', false)]],
  ];
  it.each(cases)("%s: the framework's sign makes it an error, once, and without the sign it is none", (_name, make, natives) => {
    expect(results(drive(make(), natives(true)))).toEqual([["c1", "error", true]]);
    expect(results(drive(make(), natives(false)))).toEqual([["c1", "ok", false]]);
  });
  it.each(cases)("%s: a value that only looks like a failure is none", (_name, make, _natives, looksLikeOne) => {
    expect(results(drive(make(), looksLikeOne))).toEqual([["c1", "ok", false]]);
  });
  it("openai: only `customData.isError` that is true says it", () => {
    for (const customData of [{ isError: false }, { isError: "true" }, { isError: 1 }, { deep: { isError: true } }])
      expect(results(drive(createOpenaiNormalizer({ invokeId: "i" }) as Normalizer, [...openaiReply("r1", [openaiCall]), openaiResult({}, { customData })])), JSON.stringify(customData)).toEqual([["c1", "ok", false]]);
  });
});

describe("openai: a close that waits for a result which never comes", () => {
  const make = (): Normalizer => createOpenaiNormalizer({ invokeId: "i" }) as Normalizer;
  const hostError = { type: "__host_error__", code: "E1", message: "Down." };
  const reasons: [string, string][] = [["max_output_tokens", "token_limit"], ["content_filter", "safety_blocked"]];
  it.each(reasons)("%s: held back, and then one close that says it, with the host's error or at the end", (reason, finishReason) => {
    const cut = openaiReply("r1", [openaiCall], { status: "incomplete", incomplete_details: { reason } }, "response.incomplete");
    const normalizer = make();
    expect(terminals(JSON.parse(JSON.stringify(cut.flatMap((one) => normalizer.push(one as never)))) as Raw[])).toEqual([]);
    const failed = drive(make(), [...cut, hostError]);
    expect(terminals(failed)).toMatchObject([{ type: "turn.done", finishReason, outcome: { type: "error", code: "E1", message: "Down." } }]);
    expect(failed.filter((event) => event["type"] === "turn.start")).toHaveLength(1);
    for (const end of [[], [{ type: HOST_COMPLETE }]]) expect(terminals(drive(make(), [...cut, ...end]))).toMatchObject([{ type: "turn.done", finishReason, outcome: { type: "error", code: reason } }]);
    expect(fold(failed).needsResync).toBe(false);
  });
  it("without such a reason the host's error closes the turn as an error", () => {
    expect(terminals(drive(make(), [...openaiReply("r1", [openaiCall]), hostError]))).toMatchObject([{ type: "turn.error", code: "E1" }]);
  });
  it("a reply blocked for safety while an approval waits closes paused, and says why", () => {
    const asked = { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem: { type: "function_call", callId: "c1", name: "f", arguments: "{}" } } };
    const events = drive(make(), [...openaiReply("r1", [openaiCall], { status: "incomplete", incomplete_details: { reason: "content_filter" } }, "response.incomplete"), asked]);
    expect(terminals(events)).toMatchObject([{ type: "turn.done", finishReason: "safety_blocked", outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } }]);
    expect((terminals(events)[0]?.["safety"] as Raw[]).some((one) => one["blocked"] === true)).toBe(true);
  });
});

describe("the step limit", () => {
  const says = (events: readonly Raw[]): boolean => JSON.stringify(events).includes("step_limit");
  it("openai: a run that a tool's result ended says nothing of a limit", () => {
    const folder = new URL("../fixtures/openai-one-turn/", import.meta.url);
    const files = readdirSync(folder).map((version) => new URL(`${version}/tool-ends-the-run.native.json`, folder)).filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const read = JSON.parse(readFileSync(file, "utf8")) as unknown[] | { events: unknown[] };
      expect(says(drive(createOpenaiNormalizer({ invokeId: "i", hostCompletion: true }) as Normalizer, [...(Array.isArray(read) ? read : read.events)]))).toBe(false);
    }
  });
  it("adk: ADK's own error keeps its code, and the host's word names the limit on the close alone", () => {
    const limit = { ...adkEvent("e9", []), content: undefined, errorCode: "UNKNOWN_ERROR", errorMessage: "Max number of llm calls limit of 2 exceeded" };
    const make = (): Normalizer => createAdkNormalizer({ invokeId: "i", hostCompletion: true }) as Normalizer;
    const codes = (events: readonly Raw[]): unknown[] => events.filter((event) => event["type"] === "error" || event["type"] === "turn.error").map((event) => [event["type"], event["code"]]);
    expect(codes(drive(make(), [adkCall, limit]))).toEqual([["error", "UNKNOWN_ERROR"], ["turn.error", "UNKNOWN_ERROR"]]);
    expect(codes(drive(make(), [adkCall, limit, { type: "__host_error__", code: "step_limit", message: "The run reached its limit." }]))).toEqual([["error", "UNKNOWN_ERROR"], ["turn.error", "step_limit"]]);
  });
});

describe("a person's message in the middle of a run", () => {
  const WORDS = "PLANTED words of a person";
  const claudeCall = claudeReply("m1", [{ type: "tool_use", id: "c1", name: "f", input: {} }]);
  const claudeResult = claudeFrame("user", "a", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "R" }] } });
  const piPerson = { role: "user", content: [{ type: "text", text: WORDS }], timestamp: 1 };
  const piText = piReply([{ type: "text", text: "Done." }], "stop");
  const piEnd: Raw[] = [{ type: "message_start", message: piReply([]) }, { type: "message_end", message: piText }, { type: "turn_end", message: piText, toolResults: [] }, { type: "agent_end", messages: [] }];
  const cases: [string, () => Normalizer, Raw[], Raw[], Raw[]][] = [
    ["claude, after a result", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeCall, claudeResult], [claudeFrame("user", "p", { message: { role: "user", content: [{ type: "text", text: WORDS }] } })], [claudeReply("m2", [{ type: "text", text: "Done." }]), claudeEnd]],
    ["claude, between two answers", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeReply("m1", [{ type: "text", text: "First." }])], [claudeFrame("user", "p", { message: { role: "user", content: WORDS } })], [claudeReply("m2", [{ type: "text", text: "Done." }]), claudeEnd]],
    ["pi, after a result", () => createPiNormalizer({ invokeId: "i" }) as Normalizer, [...piStart, ...piResult("R", false)], [{ type: "message_start", message: piPerson }, { type: "message_end", message: piPerson }], piEnd],
  ];
  it.each(cases)("%s: it changes nothing else, and its words are in no event of ours", (_name, make, before, person, after) => {
    const [without, withIt] = [drive(make(), [...before, ...after]), drive(make(), [...before, ...person, ...after])];
    const own = (events: readonly Raw[]): unknown[] => events.filter((event) => !String(event["type"]).startsWith("ext.")).map(({ seq: _seq, ...event }) => event);
    expect(own(withIt)).toEqual(own(without));
    expect(JSON.stringify(own(withIt))).not.toContain(WORDS);
    expect(own(without).length).toBeGreaterThan(4);
  });
});

describe("claude: a question of Claude Code that the run waits in", () => {
  const options = [{ label: "Small", description: "Up to 5" }, { label: "Large", description: "More" }];
  const question = (text: string, multiSelect: boolean): Raw => ({ question: text, header: "Size", multiSelect, options });
  const asked = (questions: Raw[]): Raw[] => {
    const call = { id: "q1", name: "AskUserQuestion", input: { questions } };
    const events = drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeReply("m1", [{ type: "tool_use", ...call }]), { ...claudeEnd, result: "", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: call }]);
    return events.filter((event) => event["type"] === "hitl.ask");
  };
  /** The entries that a client can choose from, of one answer or of each entry of a list. */
  const choicesOf = (property: Raw): Raw[] => ((property["type"] === "array" ? (property["items"] as Raw) : property)["anyOf"] ?? []) as Raw[];
  it("is a form that offers each choice and, last, the person's own words", () => {
    const [ask] = asked([question("Which size?", false), question("Which sizes?", true)]);
    const { properties } = ask?.["schema"] as { properties: Record<string, Raw> };
    expect([ask?.["kind"], Object.keys(properties)]).toEqual(["form", ["Which size?", "Which sizes?"]]);
    for (const property of Object.values(properties)) {
      const choices = choicesOf(property);
      expect(choices.map((one) => one["const"])).toEqual(["Small", "Large", undefined]);
      expect(choices.at(-1)).toEqual({ type: "string", minLength: 1 });
      expect(JSON.stringify(property)).not.toContain("oneOf"); // the words of a choice fit two entries
    }
    expect([properties["Which size?"]?.["minItems"], properties["Which sizes?"]?.["minItems"]]).toEqual([undefined, 1]);
  });
  it("is a plain approval where two questions have the same text", () => {
    expect(asked([question("Which size?", false), question("Which size?", false)])).toMatchObject([{ kind: "approval" }]);
    expect(asked([question("Which size?", false), question("Which size?", false)])[0]).not.toHaveProperty("schema");
  });
});
