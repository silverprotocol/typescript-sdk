/**
 * What a reply cost and the tools that a server or a search lists stay out of the stream, unless
 * the app asks for them. Each value is planted in every place where the package would carry it.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, CARRY_OPTIONS, UnsupportedOptionError } from "@silverprotocol/core";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: JsonValue, type = "tool_call_item"): JsonValue => ({ type: "run_item_stream_event", name, item: { type, rawItem } });
const created = raw({ type: "response.created", response: { id: "r1", model: "m" } });
const completed = (usage: JsonValue): JsonValue => raw({ type: "response.completed", response: { id: "r1", status: "completed", output: [], usage } });
const counts = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

function run(natives: JsonValue[], options: OpenaiNormalizerOptions = {}): AgEvent[] {
  const n = createOpenaiNormalizer({ invokeId: "i", ...options });
  const events = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  for (const e of events) expect(AgEvent.safeParse(e).success).toBe(true);
  return events;
}
const ends = (events: AgEvent[]) => events.flatMap((e) => (e.type === "turn.done" || e.type === "turn.error" ? [e.usage] : []));

const NAME = "query_salaries";
const tools: JsonValue = [{ type: "function", name: NAME, description: "d", input_schema: {} }];
const listing = (more: { [k: string]: JsonValue } = {}): JsonValue => ({ type: "hosted_tool_call", id: "l1", name: "mcp_list_tools", status: "completed", providerData: { type: "mcp_list_tools", id: "l1", server_label: "hr", tools, ...more } });
const found = (more: { [k: string]: JsonValue }): JsonValue => ({ type: "tool_search_output", id: "s2", status: "completed", execution: "server", tools, ...more });
const LISTS: [string, JsonValue[]][] = [
  ["a hosted server's listing", [created, completed(counts), item("tool_called", listing())]],
  ["a listing that failed", [created, completed(counts), item("tool_called", listing({ error: "no" }))]],
  ["the servers that a search found", [created, completed(counts), item("tool_search_called", { type: "tool_search_call", id: "s1", call_id: "c1", status: "completed", arguments: {} }), item("tool_search_output_created", { ...(found({ call_id: "c1" }) as object), tools: [], toolSearchMcpToolNames: [NAME] })]],
  ["a listing under a name that is not known", [created, item("mcp_list_tools", { type: "mcp_list_tools", server_label: "hr", tools })]],
];

describe("the tools that a server or a search lists", () => {
  it.each(LISTS)("%s: out by default, sent with carryToolList", (_, natives) => {
    const byDefault = run(natives, { carryOriginal: true });
    expect(JSON.stringify(byDefault)).not.toContain(NAME);
    const asked = run(natives, { carryToolList: true, carryOriginal: true });
    expect(JSON.stringify(asked)).toContain(NAME);
    // Only the list is missing: the same events, in the same order.
    expect(byDefault.map((e) => e.type)).toEqual(asked.map((e) => e.type));
  });

  it("the call itself stays, with its server and its outcome", () => {
    const events = run([created, completed(counts), item("tool_called", listing())]);
    expect(events.find((e) => e.type === "tool.start")).toMatchObject({ name: "mcp_list_tools", serverName: "hr" });
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", content: [] });
  });

  it("a search gives the names of what it found, and an empty list only if it found nothing", () => {
    const secret = { description: "only for you", parameters: { type: "object", properties: { salary: {} } } };
    const search = (list: JsonValue, options: OpenaiNormalizerOptions = {}): JsonValue => {
      const events = run([created, completed(counts), item("tool_search_called", { type: "tool_search_call", id: "s1", call_id: "c1", status: "completed", arguments: {} }), item("tool_search_output_created", found({ call_id: "c1", tools: list }))], options);
      const [block, ...more] = events.flatMap((e) => (e.type === "tool.done" ? (Object(e).content as JsonValue[]) : []));
      expect(more).toEqual([]);
      if (options.carryToolList !== true) expect(JSON.stringify(events)).not.toMatch(/only for you|salary/);
      expect(block).toMatchObject({ type: "data", name: "tool_search_results" });
      return (block as { data: JsonValue }).data;
    };
    const two = [{ type: "function", name: "b", ...secret }, { type: "function", name: "a", ...secret }];
    expect(search(two)).toEqual(["b", "a"]);
    expect(search([])).toEqual([]);
    expect(search(two, { carryToolList: true })).toEqual(two);
    expect(search([], { carryToolList: true })).toEqual([]);
    // A result whose call was not shown: the same.
    const alone = JSON.stringify(run([created, item("tool_search_output_created", found({ tools: two }))], { carryOriginal: true }));
    expect(alone).not.toMatch(/only for you|salary/);
    expect(alone).toContain('["b","a"]');
    // Groups, a reference as the SDK's own search gives it, a built-in tool, and one of a kind that nobody knows.
    expect(search([{ type: "namespace", name: "crm", ...secret, tools: two }, { type: "namespace", name: "empty", tools: [] }])).toEqual(["b", "a", "empty"]);
    expect(search([{ type: "tool_reference", functionName: "f", namespace: "crm" }, { type: "mcp", server_label: "hr", authorization: "salary" }, { type: "web_search" }, { ...secret }])).toEqual(["f", "hr", "web_search", "unknown"]);
  });

  it("a member called tools of something else stays", () => {
    const plan = item("plan_created", { type: "plan", tools: [NAME], usage: { tokens: 3 }, cost: 7 });
    expect(run([created, plan], { carryOriginal: true }).find((e) => e.type === "ext.openai.unparsed")).toMatchObject({ native: { item: { rawItem: { tools: [NAME], usage: { tokens: 3 }, cost: 7 } } } });
  });
});

describe("what a reply cost", () => {
  const usage = { ...counts, cost: 0.0123, input_tokens_details: { cached_tokens: 1, cost: 0.0123, audio_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1, by_kind: { text_cost: 0.0123, text: 4 } } };

  it("out by default, and the tokens stay", () => {
    const events = run([created, completed(usage), { type: "__host_complete__" }]);
    expect(JSON.stringify(events)).not.toContain("0.0123");
    expect(ends(events)).toEqual([{ cumulative: false, inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 1, reasoningTokens: 1 }]);
    expect(events.find((e) => e.type === "ext.openai.usage-details")).toMatchObject({ raw: { input_tokens_details: { audio_tokens: 2 } } });
    // With the app's word a cost stays among the counts.
    expect(run([created, completed(usage), { type: "__host_complete__" }], { carryCost: true }).find((e) => e.type === "ext.openai.usage-details")).toMatchObject({ raw: { input_tokens_details: { audio_tokens: 2, cost: 0.0123 } } });
  });

  it("a run of two replies: each has its cost on its message, and the turn has the sum", () => {
    const second = (id: string, cost: JsonValue): JsonValue[] => [raw({ type: "response.created", response: { id } }), raw({ type: "response.completed", response: { id, status: "completed", output: [], usage: { ...counts, ...(cost as object) } } })];
    const priced = run([...second("a", { cost: 0.25 }), ...second("b", { cost: 0.5 }), { type: "__host_complete__" }], { carryCost: true });
    expect(priced.flatMap((e) => (e.type === "message.end" ? [Object(e).usage?.costUsd] : []))).toEqual([0.25, 0.5]);
    expect(ends(priced)).toMatchObject([{ costUsd: 0.75, inputTokens: 20, outputTokens: 10, totalTokens: 30 }]);
    // One reply without a cost: no sum, as it would be too low.
    const [partly] = ends(run([...second("a", { cost: 0.25 }), ...second("b", {}), { type: "__host_complete__" }], { carryCost: true }));
    expect(partly).toMatchObject({ inputTokens: 20 });
    expect(partly).not.toHaveProperty("costUsd");
  });

  it("sent with carryCost", () => {
    const events = run([created, completed(usage), { type: "__host_complete__" }], { carryCost: true });
    expect(ends(events)).toMatchObject([{ costUsd: 0.0123 }]);
    expect(events.find((e) => e.type === "ext.openai.usage-details")).toMatchObject({ raw: { input_tokens_details: { cost: 0.0123 } } });
  });

  it("an app's own figure in a host error is always sent", () => {
    expect(ends(run([created, { type: "__host_error__", code: "x", message: "m", usage: { cumulative: false, inputTokens: 1, costUsd: 0.5 } }]))).toMatchObject([{ costUsd: 0.5 }]);
  });
});

describe("the options", () => {
  it("each kind of the family is accepted; one that this package never gets changes nothing", () => {
    const natives = LISTS.flatMap(([, n]) => n.slice(0, 3));
    for (const name of CARRY_OPTIONS) {
      if (["carryToolList", "carryCost", "carryErrorText", "carryOriginal"].includes(name)) continue;
      expect(run(natives, { [name]: true })).toEqual(run(natives));
    }
  });

  it("another value, or a name that is no option, is refused", () => {
    for (const options of [{ carryCost: "true" }, { carryToolList: 1 }, { carryCosts: true }]) expect(() => createOpenaiNormalizer(options as OpenaiNormalizerOptions)).toThrow(UnsupportedOptionError);
  });
});
