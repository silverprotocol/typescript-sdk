/**
 * Whatever a native event holds, only events that fit the schema come out, and what can't be
 * read is said. Each row puts values of another type in one member of a run.
 * The run without them, checked the same way, is its control.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, NORMALIZER_ERROR_MESSAGE, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };

const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, body: Json): Json => ({ type: "run_item_stream_event", name, item: body });
const created = raw({ type: "response.created", response: { id: "r1" } });
const end = (type: string, response: Json): Json => raw({ type, response: { id: "r1", output: [], ...response } });
const completed = end("response.completed", {});
/** What the reply's end lists when its text is "Hello". */
const hello = [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "Hello" }] }];
const added = raw({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "c1", name: "look_up", arguments: "" } });
const argsDelta = raw({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{}" });
const argsDone = raw({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" });
const text = raw({ type: "response.output_text.delta", item_id: "m1", delta: "Hello" });
const result = item("tool_output", { rawItem: { type: "function_call_result", callId: "c1", name: "look_up", status: "completed", output: "R" } });
const call = (rawItem: Json): Json => item("tool_called", { rawItem });
const output = (rawItem: Json): Json => item("tool_output", { rawItem: { callId: "b1", ...rawItem } });
const hosted = call({ type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", output: "R" });
const builtins: Json[] = [
  { type: "shell_call", id: "i1", callId: "b1", action: { commands: ["ls"] } },
  { type: "apply_patch_call", id: "i1", callId: "b1", operation: { type: "delete_file", path: "a" } },
  { type: "computer_call", id: "i1", callId: "b1", action: { type: "screenshot" } },
  { type: "program", id: "i1", callId: "b1", code: "1" },
];
const screenshot = output({ type: "computer_call_result", output: { type: "computer_screenshot", data: "data:image/png;base64,AAAA" } });
const patched = output({ type: "apply_patch_call_output", status: "completed", output: "ok" });
const computed = output({ type: "program_output", status: "completed", output: "1" });
const handoffAsked = item("handoff_requested", { rawItem: { type: "function_call", callId: "c1", name: "look_up", arguments: "{}" } });
const handedOff = item("handoff_occurred", { targetAgent: { name: "B" }, rawItem: { type: "function_call_result", callId: "c1", name: "look_up", status: "completed", output: "B" } });
const usage = { input_tokens: 1, output_tokens: 2, total_tokens: 3, cost: 4 };

/** The native, with `value` in the member at `path`. */
function put(native: Json, path: string, value: JsonValue): Json {
  const out = structuredClone(native);
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  let at: JsonValue | undefined = out;
  for (const key of keys) at = typeof at === "object" && at !== null && !Array.isArray(at) ? at[key] : undefined;
  if (typeof at !== "object" || at === null || Array.isArray(at) || !Object.hasOwn(at, last)) throw new Error(`no member ${path}`);
  at[last] = value;
  return out;
}

function run(natives: Json[]): AgEvent[] {
  const n = createOpenaiNormalizer({ invokeId: "i", carryCost: true, carryToolList: true });
  return [...natives.flatMap((native) => n.push(native)), ...n.flush()];
}

/** The events, after the checks every run has to pass. */
function checkedRun(natives: Json[]): AgEvent[] {
  const events = run(natives);
  const view = new Reducer();
  events.forEach((event, i) => {
    expect(AgEvent.safeParse(event).error, JSON.stringify(event)).toBeUndefined();
    expect(event.seq).toBe(i);
    view.push(event);
  });
  expect(view.needsResync).toBe(false);
  return events;
}

const errors = (events: AgEvent[]): AgEvent[] => events.filter((e) => e.type === "error");
const types = (events: AgEvent[]): string[] => events.map((e) => e.type);
const has = (events: AgEvent[], type: string): boolean => types(events).includes(type);
const WRONG: JsonValue[] = [1, true, [], [null], {}];
const EVENT = "data.event.";
const RAW_ITEM = "item.rawItem.";

type Row = [what: string, natives: Json[], at: Json, path: string, nullToo: boolean];

/** The native with the wrong member is skipped. */
const SKIPPED: Row[] = [
  ["a text piece", [created, text, completed], text, `${EVENT}delta`, true],
  ["the id of a text piece", [created, text, completed], text, `${EVENT}item_id`, false],
  ...(["delta", "item_id"] as const).map((m): Row => {
    const refusal = raw({ type: "response.refusal.delta", item_id: "m1", delta: "No" });
    return [`${m} of a refusal piece`, [created, refusal, completed], refusal, EVENT + m, m !== "item_id"];
  }),
  ...(["refusal", "item_id"] as const).map((m): Row => {
    const refusal = raw({ type: "response.refusal.done", item_id: "m1", refusal: "No" });
    return [`${m} of a whole refusal`, [created, refusal, completed], refusal, EVENT + m, m !== "item_id"];
  }),
  ["a piece of the arguments", [created, added, argsDelta, argsDone, completed, result], argsDelta, `${EVENT}delta`, true],
  ["the id of a piece of the arguments", [created, added, argsDelta, argsDone, completed, result], argsDelta, `${EVENT}item_id`, true],
  ["the id of the whole arguments", [created, added, argsDelta, argsDone, completed, result], argsDone, `${EVENT}item_id`, true],
  ["the call id of a function call", [created, added, argsDelta, argsDone, completed], added, `${EVENT}item.call_id`, true],
  ["the name of a function call", [created, added, argsDelta, argsDone, completed], added, `${EVENT}item.name`, true],
  ["the call id of a function result", [created, added, argsDone, completed, result], result, `${RAW_ITEM}callId`, true],
  ["the whole item of a call", [created, completed, hosted], hosted, "item.rawItem", true],
  ["the name of a hosted call", [created, completed, hosted], hosted, `${RAW_ITEM}name`, true],
  ...builtins.flatMap((rawItem): Row[] => {
    const native = call(rawItem);
    return [
      [`the type of a ${String(rawItem["type"])}`, [created, completed, native], native, `${RAW_ITEM}type`, true],
      [`the call id of a ${String(rawItem["type"])}`, [created, completed, native], native, `${RAW_ITEM}callId`, true],
    ];
  }),
  ...[screenshot, patched, computed, output({ type: "shell_call_output", output: [] })].map((native, i): Row => [`the call id of result ${i}`, [created, completed, native], native, `${RAW_ITEM}callId`, true]),
  ["the call id of a handoff", [created, added, argsDone, completed, handoffAsked, handedOff], handedOff, `${RAW_ITEM}callId`, true],
  ...builtins.slice(0, 3).map((rawItem): Row => {
    const ask = item("tool_approval_requested", { rawItem });
    return [`the call id of an ask for a ${String(rawItem["type"])}`, [created, completed, ask], ask, `${RAW_ITEM}callId`, true];
  }),
];
const hostedAsk = item("tool_approval_requested", { rawItem: { type: "hosted_tool_call", id: "mcpr_1", name: "mcp_approval_request" } });
SKIPPED.push(["the id of an ask for a hosted call", [created, completed, hostedAsk], hostedAsk, `${RAW_ITEM}id`, false]);

const incomplete = end("response.incomplete", { incomplete_details: { reason: "a_new_reason" } });
const cut = end("response.completed", { incomplete_details: { reason: "max_output_tokens" } });
const failed = end("response.failed", { error: { message: "no", code: "server_error" } });
const searchTool = item("tool_search_called", { rawItem: { type: "tool_search_call", id: "ts_1", callId: "s1", arguments: {} } });

/** Only the wrong member is left out: the event it would be in still comes. */
/** The app says that the run is over: these replies have no text. */
const over: Json = { type: "__host_complete__" };

const LEFT_OUT: [...Row, still: string][] = [
  ["the item id of a function call", [created, added, argsDone, completed, result], added, `${EVENT}item.id`, false, "tool.start"],
  ["the item id of a hosted call", [created, completed, hosted], hosted, `${RAW_ITEM}id`, false, "tool.done"],
  ["the output of a hosted call", [created, completed, hosted], hosted, `${RAW_ITEM}output`, false, "tool.done"],
  ["the item id of a tool search", [created, completed, searchTool], searchTool, `${RAW_ITEM}id`, false, "tool.start"],
  ...builtins.map((rawItem): [...Row, string] => {
    const native = call(rawItem);
    return [`the item id of a ${String(rawItem["type"])}`, [created, completed, native], native, `${RAW_ITEM}id`, false, "tool.start"];
  }),
  ["a screenshot", [created, completed, screenshot], screenshot, `${RAW_ITEM}output.data`, true, "tool.done"],
  ["the output with the screenshot", [created, completed, screenshot], screenshot, `${RAW_ITEM}output`, true, "tool.done"],
  ["the output of a patch", [created, completed, patched], patched, `${RAW_ITEM}output`, false, "tool.done"],
  ["the output of a program", [created, completed, computed], computed, `${RAW_ITEM}output`, true, "tool.done"],
  ["the name of the agent a handoff goes to", [created, added, argsDone, completed, handoffAsked, handedOff], handedOff, "item.targetAgent.name", true, "handoff"],
  ["why a reply is incomplete", [created, incomplete], incomplete, `${EVENT}response.incomplete_details.reason`, false, "turn.done"],
  ["the reason in a completed reply", [created, cut, over], cut, `${EVENT}response.incomplete_details.reason`, false, "turn.done"],
  ["the text of a failure", [created, failed], failed, `${EVENT}response.error.message`, false, "turn.error"],
  ["the code of a failure", [created, failed], failed, `${EVENT}response.error.code`, false, "turn.error"],
];

const change = (natives: Json[], at: Json, path: string, value: JsonValue): Json[] => natives.map((n) => (n === at ? put(n, path, value) : n));

describe("a member of another type", () => {
  it.each(SKIPPED)("%s: its native is skipped, with an error", (_, natives, at, path, nullToo) => {
    expect(errors(checkedRun(natives))).toEqual([]);
    const rest = types(checkedRun(natives.filter((n) => n !== at)));
    for (const value of [...WRONG, ...(nullToo ? [null] : [])]) {
      const events = checkedRun(change(natives, at, path, value));
      expect(errors(events)).toMatchObject([{ message: NORMALIZER_ERROR_MESSAGE, code: "TypeError" }]);
      expect(types(events).filter((t) => t !== "error")).toEqual(rest);
    }
  });

  it.each(LEFT_OUT)("%s: the member is left out, with an error", (_, natives, at, path, nullToo, still) => {
    const whole = checkedRun(natives);
    expect(errors(whole)).toEqual([]);
    expect(has(whole, still)).toBe(true);
    for (const value of [...WRONG, null]) {
      const events = checkedRun(change(natives, at, path, value));
      // `null` in an optional member means that there is none.
      expect(errors(events)).toHaveLength(value !== null || nullToo ? 1 : 0);
      expect(has(events, still)).toBe(true);
      expect(types(events).filter((t) => t.startsWith("turn."))).toEqual(types(whole).filter((t) => t.startsWith("turn.")));
    }
  });

  it("a usage counter that is no real number is left out, and the turn still ends with the others", () => {
    for (const type of ["response.completed", "response.incomplete"]) {
      const closing = end(type, { usage });
      for (const [counter, field] of [["input_tokens", "inputTokens"], ["output_tokens", "outputTokens"], ["total_tokens", "totalTokens"], ["cost", "costUsd"]] as const) {
        const whole = checkedRun([created, closing, over]).at(-1);
        for (const value of [NaN, Infinity, "5", "", ...WRONG.slice(1), null]) {
          const events = checkedRun(change([created, closing, over], closing, `${EVENT}response.usage.${counter}`, value));
          const last = events.at(-1);
          if ((last?.type !== "turn.done" && last?.type !== "turn.error") || (whole?.type !== "turn.done" && whole?.type !== "turn.error")) throw new Error("the turn did not end");
          expect(last.type).toBe(whole.type);
          expect(whole.usage).toHaveProperty(field);
          expect(last.usage).toEqual(Object.fromEntries(Object.entries(whole.usage ?? {}).filter(([k]) => k !== field)));
        }
      }
    }
  });

  it("an ask with an unreadable call id never names another call", () => {
    const ask = item("tool_approval_requested", { rawItem: { type: "function_call", id: "fc_1", callId: "c1", name: "look_up", arguments: "{}" } });
    expect(checkedRun([created, added, argsDone, completed, ask]).find((e) => e.type === "hitl.ask")).toMatchObject({ toolCallId: "c1" });
    for (const value of [...WRONG, null]) expect(has(checkedRun([created, added, argsDone, completed, put(ask, `${RAW_ITEM}callId`, value)]), "hitl.ask")).toBe(false);
  });

  it("the turn of an ask that is not sent ends as aborted, not as paused", () => {
    const ask = item("tool_approval_requested", { rawItem: { type: "function_call", id: "fc_1", callId: "c1", name: "look_up", arguments: "{}" } });
    expect(checkedRun([created, added, argsDone, completed, ask]).at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused" } });
    expect(checkedRun([created, added, argsDone, completed, put(ask, `${RAW_ITEM}callId`, 1)]).at(-1)).toMatchObject({ type: "turn.abort" });
  });

  it("the result of a call that was not opened, and the reply after it, still arrive", () => {
    const next = [raw({ type: "response.created", response: { id: "r2" } }), text, raw({ type: "response.completed", response: { id: "r2", output: hello } })];
    const runs: Json[][] = [
      [created, completed, call({ type: "new_call", callId: "c1" }), result],
      [created, put(added, `${EVENT}item.call_id`, 1), argsDone, completed, result],
      [created, put(added, `${EVENT}item.name`, 1), argsDone, completed, result],
    ];
    for (const natives of runs) {
      const events = checkedRun([...natives, ...next]);
      expect(has(events, "tool.start")).toBe(false);
      expect(events.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "c1", content: [{ type: "text", text: "R" }] });
      expect(events.find((e) => e.type === "text.delta")).toMatchObject({ delta: "Hello" });
      expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    }
  });

  it("a kind of call this package doesn't know is not opened as a call with no id", () => {
    const events = checkedRun([created, completed, call({ type: "new_call", callId: "n1", name: "n" })]);
    expect(has(events, "tool.start")).toBe(false);
    expect(errors(events)).toEqual([]);
    expect(events.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unknown", name: "new_call" }]);
  });

  it("a program with a member missing keeps the other one as its input", () => {
    const inputs: Json[] = [{ code: "1" }, { fingerprint: "f" }, {}];
    for (const input of inputs) {
      expect(checkedRun([created, completed, call({ type: "program", callId: "b1", ...input })]).find((e) => e.type === "tool.args.assembled")).toMatchObject({ input });
    }
  });

  it("the next natives go on as before", () => {
    const events = checkedRun([created, put(text, `${EVENT}delta`, 1), text, end("response.completed", { output: hello })]);
    expect(events.find((e) => e.type === "text.delta")).toMatchObject({ delta: "Hello" });
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });
});
