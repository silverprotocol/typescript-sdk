// Contract cases of small rules: what a host's words change, and how single packages show a card, a failure or an answer.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_ASK, HOST_ASK_END, HOST_COMPLETE, HOST_ERROR, HOST_INPUT_REPORT, type JsonValue, Reducer } from "@silverprotocol/core";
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

const native = (path: string): JsonValue[] => {
  const read = JSON.parse(readFileSync(new URL(`../fixtures/${path}.native.json`, import.meta.url), "utf8")) as JsonValue[] | { events: JsonValue[] };
  return Array.isArray(read) ? read : read.events;
};
const drive = (normalizer: Normalizer, natives: readonly unknown[], flush = true): AgEvent[] => [
  ...natives.flatMap((one) => normalizer.push(one as never)),
  ...(flush ? normalizer.flush() : []),
];
const fold = (events: AgEvent[], reader = new Reducer()): Reducer => {
  for (const event of events) reader.push(event);
  return reader;
};
const of = (events: AgEvent[], type: string): Raw[] => (events as unknown as Raw[]).filter((event) => event["type"] === type);
const terminals = (events: AgEvent[]): Raw[] => (events as unknown as Raw[]).filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])));
const pausedAsks = (terminal: Raw | undefined): Raw[] => {
  const outcome = terminal?.["outcome"] as { type?: string; asks?: Raw[] } | undefined;
  return outcome?.type === "paused" ? (outcome.asks ?? []) : [];
};

describe("what a host's words change", () => {
  const done = { type: HOST_COMPLETE };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const pi = (content: Raw[]): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 1 });
  const claude = (type: string, more: Raw): Raw => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
  const spoken = [{ type: "text", text: "Hello." }];
  const counted = { input_tokens: 1, output_tokens: 1 };
  /** What the run gives before its end, and what says that it has ended. */
  const packages: [string, (more?: Raw) => Normalizer, unknown[], unknown[]][] = [
    ["claude-agent-sdk", (more = {}) => createClaudeNormalizer({ invokeId: "i1", ...more }),
      [claude("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: spoken, stop_reason: null, usage: counted } })],
      [claude("result", { subtype: "success", is_error: false, result: "Hello.", stop_reason: "end_turn", usage: counted, modelUsage: {}, total_cost_usd: 0, permission_denials: [] })]],
    ["google-adk", (more = {}) => createAdkNormalizer({ invokeId: "i1", hostCompletion: true, ...more }),
      [{ invocationId: "inv", author: "agent", id: "e1", content: { role: "model", parts: spoken.map(({ text }) => ({ text })) }, partial: true },
        { invocationId: "inv", author: "agent", id: "e1", content: { role: "model", parts: spoken.map(({ text }) => ({ text })) }, finishReason: "STOP" }], [done]],
    ["openai-agents", (more = {}) => createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true, ...more }), native("openai-one-turn/0.25.0/text"), [done]],
    ["pi", (more = {}) => createPiNormalizer({ invokeId: "i1", ...more }),
      [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: pi([]) }, { type: "message_end", message: pi(spoken) }],
      [{ type: "turn_end", message: pi(spoken), toolResults: [] }, { type: "agent_end", messages: [] }, done]],
    ["vercel-ai", (more = {}) => createVercelNormalizer({ invokeId: "i1", ...more }),
      [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "Hello." }, { type: "text-end", id: "t" }],
      [{ type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, response: { id: "r", modelId: "m", timestamp: "2026-01-01T00:00:00.000Z" } },
        { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }]],
  ];
  const question = (askId: string, more: Raw = {}): Raw => ({ type: HOST_ASK, ask: { askId, kind: "form", message: "WORDS of a question?", ...more } });
  const signs = (events: AgEvent[]): Raw[] => (JSON.parse(JSON.stringify(events)) as Raw[]).filter(({ type }) => /^ext\..+\.unparsed$/.test(String(type)));
  for (const [name, make, open, end] of packages) {
    it(`${name}: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question`, () => {
      const [plain, whole] = [{}, { carryOriginal: true }].map((more) => drive(make(more), [...open, question("q1"), { type: HOST_ASK_END, askId: 4711, more: "WORDS" }, ...end]));
      const own = signs(whole ?? []).filter(({ unit }) => unit === "event");
      expect(own).toMatchObject([{ reason: "malformed" }]);
      expect(own).toMatchObject(signs(plain ?? []).map(({ reason, unit }) => ({ reason, unit })));
      expect(JSON.stringify(own)).not.toMatch(/WORDS|4711|original/);
      expect(of(whole ?? [], "error")).toEqual([]);
      expect(terminals(whole ?? []).flatMap(pausedAsks).map(({ askId }) => askId)).toEqual(["q1"]);
    });
    it(`${name}: a member of the question event that nobody reads changes nothing`, () => {
      const fed = (more: Raw): AgEvent[] => drive(make(), [...open, { ...question("q1"), ...more }, ...end]);
      expect(fed({ zzNew: "WORDS", ofSomebody: true, toString: 1 })).toEqual(fed({}));
    });
    it(`${name}: the sign of a refused report names no member that wasn't there`, () => {
      const normalizer = make();
      const entry = { inputId: "a", reportNumber: 1, turnIds: [], asks: [], running: [] };
      const fed = (one: unknown): Raw[] => signs(normalizer.push(one as never));
      drive(normalizer, open, false);
      expect(fed({ type: HOST_INPUT_REPORT, inputs: [entry] })).toMatchObject([{ unit: "event", reason: "unplaced" }]);
      drive(normalizer, end, false);
      expect(fed({ type: HOST_INPUT_REPORT, inputs: [{ ...entry, reportNumber: "WORDS" }] })).toMatchObject([{ unit: "event", reason: "malformed" }]);
      const [sign] = fed({ type: HOST_INPUT_REPORT, inputs: [{ ...entry, zzOne: "WORDS", zzTwo: "WORDS" }] });
      expect(sign).toMatchObject({ unit: "member", reason: "unknown" });
      expect([undefined, "zzOne", "zzTwo"]).toContain(sign?.["name"]);
    });
  }
});

describe("openai", () => {
  const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const item = (name: string, one: Raw): Raw => ({ type: "run_item_stream_event", name, item: one });
  const make = (more: Raw = {}): Normalizer => createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true, ...more });
  const created = raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } });
  const completed = (output: Raw[]): Raw => raw({ type: "response.completed", response: { id: "r1", status: "completed", model: "m", output, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } });
  const search = { type: "web_search_call", id: "ws1", status: "completed", action: { type: "search", query: "q" } };
  const announce = [created, raw({ type: "response.output_item.added", output_index: 0, item: { type: "web_search_call", id: "ws1", status: "in_progress" } })];
  it("a tool that the provider runs has its card where the stream announces it, and one result", () => {
    const normalizer = make();
    const first = drive(normalizer, announce, false);
    expect(of(first, "tool.start")).toMatchObject([{ toolCallId: "ws1" }]);
    const called = item("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "ws1", name: "web_search_call", status: "completed", providerData: search } });
    const rest = drive(normalizer, [raw({ type: "response.output_item.done", output_index: 0, item: search }), completed([search]), called, { type: HOST_COMPLETE }]);
    expect(of(rest, "tool.start")).toEqual([]);
    expect(of(rest, "tool.done")).toMatchObject([{ toolCallId: "ws1", outcome: "ok" }]);
    expect(fold([...first, ...rest]).needsResync).toBe(false);
  });
  it("one that the stream announces and never delivers keeps its card and gets no result", () => {
    const events = drive(make(), announce);
    expect(of(events, "tool.start")).toMatchObject([{ toolCallId: "ws1" }]);
    expect(of(events, "tool.done")).toEqual([]);
  });
  it("thinking and text start in the order in which the stream starts them, and wait for nothing", () => {
    const thought = { type: "reasoning", id: "rs1", summary: [{ type: "summary_text", text: "Hm." }] };
    const said = { type: "message", id: "msg1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello.", annotations: [] }] };
    const thinks = [raw({ type: "response.output_item.added", output_index: 0, item: { ...thought, summary: [] } }), raw({ type: "response.reasoning_summary_part.added", item_id: "rs1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
      raw({ type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: "Hm." }), raw({ type: "response.output_item.done", output_index: 0, item: thought })];
    const speaks = [raw({ type: "response.output_item.added", output_index: 1, item: { ...said, status: "in_progress", content: [] } }), raw({ type: "response.content_part.added", item_id: "msg1", output_index: 1, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }),
      raw({ type: "response.output_text.delta", item_id: "msg1", output_index: 1, content_index: 0, delta: "Hello." }), raw({ type: "response.output_item.done", output_index: 1, item: said })];
    const items = [item("reasoning_item_created", { type: "reasoning_item", rawItem: { type: "reasoning", id: "rs1", content: [{ type: "input_text", text: "Hm." }] } }),
      item("message_output_created", { type: "message_output_item", rawItem: { type: "message", id: "msg1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello." }] } })];
    const normalizer = make();
    const before = drive(normalizer, [created, ...thinks, ...speaks], false);
    const events = [...before, ...drive(normalizer, [completed([thought, said]), ...items, { type: HOST_COMPLETE }])];
    const starts = (all: AgEvent[]): unknown[] => all.map(({ type }) => type).filter((type) => type === "reasoning.start" || type === "text.start");
    expect(starts(before)).toEqual(["reasoning.start", "text.start"]);
    expect(starts(events)).toEqual(["reasoning.start", "text.start"]);
  });
  it("in every recording in which a reply thinks before it speaks, the thinking starts first, and each part starts once", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const routes = { responses: 0, adapter: 0 };
    for (const name of readdirSync(corpus)) {
      const file = new URL(`${name}/openai.native.json`, corpus);
      if (!existsSync(file)) continue;
      const natives = JSON.parse(readFileSync(file, "utf8")) as { data?: { event?: Raw & { item?: Raw } } }[];
      const kinds = natives.map(({ data }) => (data?.event?.item?.["type"] === "reasoning" ? "response.reasoning" : String(data?.event?.["type"])));
      const [thinks, speaks] = [kinds.findIndex((kind) => /^(response\.)?reasoning/.test(kind)), kinds.findIndex((kind) => /^(text-start|response\.output_text\.delta)$/.test(kind))];
      if (thinks < 0 || speaks < thinks) continue;
      routes[kinds[thinks]?.startsWith("response.") ? "responses" : "adapter"] += 1;
      const starts = drive(make({ hostCompletion: false }), natives).flatMap((event) => (event.type === "reasoning.start" || event.type === "text.start" ? [event as unknown as Raw] : []));
      expect([name, starts[0]?.["type"]]).toEqual([name, "reasoning.start"]);
      expect([name, new Set(starts.map(({ id }) => id)).size]).toEqual([name, starts.length]);
      expect([name, starts.some(({ type }) => type === "text.start")]).toEqual([name, true]);
    }
    expect(routes.responses).toBeGreaterThan(0);
    expect(routes.adapter).toBeGreaterThan(0);
  });
  it("the picture of a screen is an image", () => {
    const [id, action] = ["cu1", { type: "screenshot" }];
    const wire = { type: "computer_call", id, call_id: "c1", status: "completed", action, pending_safety_checks: [] };
    const events = drive(make(), [created, completed([wire]), item("tool_called", { type: "tool_call_item", rawItem: { type: "computer_call", id, callId: "c1", status: "completed", action } }),
      item("tool_output", { type: "tool_call_output_item", executionStatus: "executed", rawItem: { type: "computer_call_result", callId: "c1", output: { type: "computer_screenshot", data: "data:image/png;base64,iVBORw0KGgo=" } } }), { type: HOST_COMPLETE }]);
    expect(of(events, "tool.done")).toMatchObject([{ toolCallId: "c1", outcome: "ok", content: [{ type: "image" }] }]);
  });
  it("a refusal alone, then the host's failure: the turn closes as refused, with the failure and what was counted", () => {
    const said = { type: "message", id: "msg1", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "I can't." }] };
    const open = [created, raw({ type: "response.output_item.added", output_index: 0, item: { ...said, status: "in_progress", content: [] } }), raw({ type: "response.refusal.delta", item_id: "msg1", output_index: 0, content_index: 0, delta: "I can't." }), raw({ type: "response.output_item.done", output_index: 0, item: said }), completed([said])];
    const events = drive(make(), [...open, { type: HOST_ERROR, code: "E1", message: "WORDS" }]);
    expect(terminals(events)).toMatchObject([{ type: "turn.done", finishReason: "refusal", usage: { inputTokens: 3, outputTokens: 2 }, outcome: { type: "error", code: "E1" } }]);
    expect(terminals(drive(make(), open)).filter(({ outcome }) => (outcome as Raw | undefined)?.["type"] === "error" && (outcome as Raw)["code"] === "E1")).toEqual([]);
  });
});

describe("the others", () => {
  it("adk: the end of a stopped run settles no question's own call", () => {
    const folder = new URL("../fixtures/adk-abort/", import.meta.url);
    let seen = 0;
    for (const file of readdirSync(folder).filter((one) => one.endsWith(".native.json"))) {
      const read = JSON.parse(readFileSync(new URL(file, folder), "utf8")) as Raw[] | { events: Raw[] };
      const natives = Array.isArray(read) ? read : read.events;
      const parts = natives.flatMap((one) => ((one["content"] as { parts?: Raw[] } | undefined)?.parts ?? []));
      const own = parts.flatMap(({ functionResponse }) => (/^adk_request_(confirmation|credential)$/.test(String((functionResponse as Raw | undefined)?.["name"])) ? [(functionResponse as Raw)["id"]] : []));
      seen += own.length;
      const events = drive(createAdkNormalizer({ invokeId: "i1" }), natives) as unknown as Raw[];
      expect(events.filter(({ type, toolCallId }) => String(type).startsWith("tool.") && own.includes(toolCallId))).toEqual([]);
    }
    expect(seen).toBeGreaterThan(0);
  });
  const vercel = (parts: Raw[], more: Raw = {}): Raw[] => of(drive(createVercelNormalizer({ invokeId: "i1", ...more }), [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts]), "tool.done");
  const call = { type: "tool-call", toolCallId: "c1", toolName: "look", input: {} };
  it("vercel: a tool that the provider ran and that failed reads as failed, and an app's own tool with such a member doesn't", () => {
    const record = (error: unknown): Raw => ({ type: "call", serverLabel: "s", name: "look", arguments: "{}", output: "o", error });
    const result = (output: unknown, more: Raw): Raw[] => vercel([{ ...call, ...more }, { type: "tool-result", toolCallId: "c1", toolName: "look", input: {}, output, ...more }]);
    for (const error of ["Down.", { code: 1 }, 0, "", false]) expect(result(record(error), { providerExecuted: true })).toMatchObject([{ outcome: "error", isError: true }]);
    for (const error of [null, undefined]) expect(result(record(error), { providerExecuted: true })).toMatchObject([{ outcome: "ok" }]);
    expect(result({ error: "Down." }, {})).toMatchObject([{ outcome: "ok" }]);
  });
  it("vercel: a tool that throws has a fixed sentence, and its own words on the host's choice", () => {
    const parts = [call, { type: "tool-error", toolCallId: "c1", toolName: "look", input: {}, error: new Error("WORDS") }];
    expect(vercel(parts)).toMatchObject([{ outcome: "error", isError: true }]);
    expect(JSON.stringify(vercel(parts))).not.toContain("WORDS");
    expect(String(vercel(parts)[0]?.["errorText"])).not.toBe("undefined");
    expect(vercel(parts, { carryErrorText: true })).toMatchObject([{ outcome: "error", isError: true, errorText: "WORDS" }]);
  });
  it("claude: a failure that the framework writes as a message is a notice with the fixed sentence, and with its words on the host's choice", () => {
    const frame = { type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, error: "rate_limit", is_api_error_message: true, message: { id: "m1", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "WORDS", citations: null }], stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 } } };
    const plain = JSON.stringify(drive(createClaudeNormalizer({ invokeId: "i1" }), [frame]));
    expect(plain).not.toContain("WORDS");
    expect(plain).toContain("text.delta");
    expect(JSON.stringify(drive(createClaudeNormalizer({ invokeId: "i1", carryErrorText: true }), [frame]))).toContain("WORDS");
  });
  it("core: the input that a call ran with stays when a later end of the call doesn't carry it", () => {
    const events = [
      { type: "turn.start", seq: 0, turnId: "t", threadId: "th" }, { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "t", threadId: "th" }, { type: "tool.start", seq: 2, toolCallId: "c", name: "x", turnId: "t", messageId: "m" },
      { type: "tool.done", seq: 3, toolCallId: "c", turnId: "t", outcome: "ok", content: [], more: true, executedInput: { a: 1 } }, { type: "tool.done", seq: 4, toolCallId: "c", turnId: "t", outcome: "ok", content: [{ type: "text", text: "2" }] },
    ] as unknown as AgEvent[];
    const held = JSON.stringify(fold(events).result());
    expect(held).toContain('"executedInput":{"a":1}');
    expect(held).toContain('"text":"2"');
  });
});

describe("a part of a kind that nobody knows yet", () => {
  const part = { type: "zz_new.kind-1", zzFresh: "WORDS", deep: [{ a: 1 }] };
  const claude = (type: string, message: Raw): Raw => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, message });
  const says = (content: Raw[]): Raw => claude("assistant", { id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } });
  /** How Claude Code names a connected server at the start; the app's own servers have the source `sdk`. */
  const connected = (source: string): Raw => ({ type: "system", subtype: "init", uuid: "u-init", session_id: "s1", model: "m", cwd: "/", tools: [], mcp_servers: [{ name: "s", status: "connected", source }] });
  const adk = (role: string, one: Raw): Raw => ({ invocationId: "inv", author: role === "user" ? "user" : "agent", id: `e-${role}`, content: { role, parts: [one] } });
  const wire = { type: "function_call", id: "f1", call_id: "c1", name: "look", arguments: "{}", status: "completed" };
  const openai = (output: Raw[]): Raw[] => [{ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }, ...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
    { type: "response.completed", response: { id: "r1", status: "completed", model: "m", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }].map((event) => ({ type: "raw_model_stream_event", data: { type: "model", event } }));
  const item = (name: string, type: string, rawItem: Raw): Raw => ({ type: "run_item_stream_event", name, item: { type, rawItem, output: [part] } });
  const pi = (content: Raw[]): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 1 });
  const call = { toolCallId: "c1", toolName: "look" };
  /** The packages that can tell a tool of a connected server from the app's own. */
  const canTell = new Set(["claude-agent-sdk", "google-adk", "vercel-ai"]);
  /** What the AI SDK's own client sets on a tool of a server that it is connected to. */
  const served = { dynamic: true, toolMetadata: { clientName: "s" } };
  /** A result of a tool server's tool with such a part, and an answer of the model with one. */
  const packages: [string, () => Normalizer, Raw[], Raw[]][] = [
    ["claude-agent-sdk", () => createClaudeNormalizer({ invokeId: "i1" }), [connected("project"), says([{ type: "tool_use", id: "c1", name: "mcp__s__look", input: {} }]), claude("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [part] }] })], [says([part])]],
    ["google-adk", () => createAdkNormalizer({ invokeId: "i1" }), [adk("model", { functionCall: { id: "c1", name: "look", args: {} } }), adk("user", { functionResponse: { id: "c1", name: "look", response: { content: [part] } } })], [adk("model", { zzFresh: "WORDS" })]],
    ["openai-agents", () => createOpenaiNormalizer({ invokeId: "i1" }), [...openai([wire]), item("tool_called", "tool_call_item", { type: "function_call", id: "f1", callId: "c1", name: "look", arguments: "{}", status: "completed" }), item("tool_output", "tool_call_output_item", { type: "function_call_result", callId: "c1", name: "look", status: "completed", output: { type: "text", text: JSON.stringify([part]) } })], openai([{ ...part, id: "z1" }])],
    ["pi", () => createPiNormalizer({ invokeId: "i1" }), [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: pi([]) }, { type: "message_end", message: pi([{ type: "toolCall", id: "c1", name: "look", arguments: {} }]) },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "look", args: {} }, { type: "tool_execution_end", toolCallId: "c1", toolName: "look", result: { content: [part] }, isError: false }],
      [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: pi([]) }, { type: "message_end", message: pi([part]) }]],
    ["vercel-ai", () => createVercelNormalizer({ invokeId: "i1" }), [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", ...call, input: {}, ...served }, { type: "tool-result", ...call, input: {}, ...served, output: { content: [part] } }], [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { ...part, id: "z1" }]],
  ];
  /** The OpenAI Agents SDK hands such a part on as text, so the text of a result is read as JSON, too. */
  const read = (value: unknown): unknown => { try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return value; } };
  /** The same natives where the tool is the app's own, and without any word of it. */
  const ownTool: Record<string, (natives: Raw[]) => Raw[][]> = {
    "claude-agent-sdk": ([, ...rest]) => [[connected("sdk"), ...rest], rest],
    "vercel-ai": (natives) => [natives.map((one) => Object.fromEntries(Object.entries(one).filter(([key]) => key !== "toolMetadata")))],
  };
  const holds = (given: unknown): boolean => { const value = read(given); return typeof value === "object" && value !== null && (Object.entries(part).every(([key, one]) => JSON.stringify((value as Raw)[key]) === JSON.stringify(one)) || Object.values(value).some(holds)); };
  /** A notice has an event of its own, or stands in the part's place as a block that says it isn't whole. */
  const notices = (events: AgEvent[]): number => events.filter(({ type }) => /^ext\..+\.unparsed$/.test(type)).length + (JSON.stringify(events).match(/"partial":true/g) ?? []).length;
  for (const [name, make, result, answer] of packages) {
    it(`${name}: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out`, () => {
      const events = drive(make(), result);
      expect(of(events, "tool.done")).toHaveLength(1);
      expect(holds(of(events, "tool.done")[0])).toBe(true);
      expect(notices(events)).toBe(0);
    });
    // Only where a package can tell that a tool's server sent the part does it take out what is secret. Elsewhere the part
    // is the tool's own answer, and the package's README says that it goes out as it is.
    const secret = { password: "PLANTED-1", note: `a key sk-ant-api03-${"PLANTED2".repeat(12)} in a sentence` };
    /** What of a planted secret goes out with the part, and whether the rest does. */
    const leaves = (natives: Raw[]): { rest: boolean; password: boolean; key: boolean } => {
      const planted = JSON.parse(JSON.stringify(natives).replaceAll('"deep":[{"a":1}]', `"deep":[${JSON.stringify({ a: 1, ...secret })}]`)) as Raw[];
      const done = JSON.stringify(of(drive(make(), planted), "tool.done"));
      return { rest: ["zz_new.kind-1", "WORDS"].every((kept) => done.includes(kept)), password: done.includes("PLANTED-1"), key: done.includes("PLANTED2") };
    };
    // One SDK gives the part as text, and nothing is planted in that.
    if (name !== "openai-agents") it(`${name}: a secret in such a part ${canTell.has(name) ? "is taken out, and the rest goes out" : "goes out with it, as the tool gave it"}`, () => {
      expect(leaves(result)).toEqual({ rest: true, password: !canTell.has(name), key: !canTell.has(name) });
    });
    // A part that a rule took a value out of is still the part: `partial` stands only on a block whose `raw` is the
    // normalizer's notice in the part's place (SPEC §12), so a cleaned part carries none.
    if (canTell.has(name)) it(`${name}: such a part with a secret taken out is still the part, and nothing says that it is a notice`, () => {
      const planted = JSON.parse(JSON.stringify(result).replaceAll('"deep":[{"a":1}]', `"deep":[${JSON.stringify({ a: 1, ...secret })}]`)) as Raw[];
      const events = drive(make(), planted);
      const done = JSON.stringify(of(events, "tool.done"));
      expect(done).toContain("zz_new.kind-1");
      expect(done).not.toContain("PLANTED-1");
      expect(notices(events)).toBe(0);
    });
    const own = ownTool[name];
    if (own !== undefined) it(`${name}: from the app's own tool, or where nothing says whose it is, the part goes out as the tool gave it`, () => {
      for (const natives of own(result)) expect(leaves(natives)).toEqual({ rest: true, password: true, key: true });
    });
    it(`${name}: one that the provider or the framework sends leaves a notice, and nothing of what it held`, () => {
      const events = drive(make(), answer);
      expect(notices(events)).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain("WORDS");
    });
  }
});

describe("the words of a failure, met again in a value that is only passed on", () => {
  type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const u = { input_tokens: 1, output_tokens: 1 }; const cf = (type: string, more: Obj): Obj => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more }); const cs = (id: string, content: Obj[]): Obj => cf("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage: u } }); const cu = (id: string) => ({ type: "tool_use", id, name: "mcp__app__pay", input: {} }); const cfail = (w: string, more: Obj = {}) => cf("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: w }] }] }, ...more });
  const ae = (id: string, more: Obj): Obj => ({ invocationId: "i", author: "a", id, ...more }); const afail = (w: string) => ae("e1", { errorCode: "INTERNAL", errorMessage: w });
  const or = (event: Obj): Obj => ({ type: "raw_model_stream_event", data: { type: "model", event } }); const oresp = (id: string, output: Obj[]) => [or({ type: "response.created", response: { id, status: "in_progress", model: "m", output: [] } }), or({ type: "response.completed", response: { id, status: "completed", model: "m", output, usage: { ...u, total_tokens: 2 } } })];
  const ofail = (w: string) => oresp("r1", [{ type: "mcp_call", id: "mc1", server_label: "s", name: "look", arguments: "{}", output: null, error: w, status: "failed" }]); const ofc = { type: "function_call", id: "f1", call_id: "c1", name: "pay", arguments: "{}", status: "completed" }; const oout = (more: Obj, raw: Obj = {}): Obj => ({ type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", rawItem: { type: "function_call_result", callId: "c1", name: "pay", status: "completed", output: "ok", ...raw }, output: "ok", ...more } });
  const pm = (content: Obj[], stopReason: string, more: Obj = {}): Obj => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, timestamp: 1, ...more }); const pt = (m: Obj) => [{ type: "turn_start" }, { type: "message_start", message: m }, { type: "message_end", message: m }, { type: "turn_end", message: m, toolResults: [] }]; const pfail = (w: string) => [{ type: "agent_start" }, ...pt(pm([], "error", { errorMessage: w }))];
  const vs = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }]; const vc = (id: string, more: Obj) => ({ toolCallId: id, toolName: "look", input: {}, ...more }); const vfail = (w: string) => [...vs, { type: "tool-call", ...vc("c0", { providerExecuted: true }) }, { type: "tool-result", ...vc("c0", { providerExecuted: true }), output: { type: "call", serverLabel: "s", name: "look", arguments: "{}", error: w } }];
  const places: Obj = {
    Claude: { make: (o: Obj) => createClaudeNormalizer({ invokeId: "i", ...o }), fail: (w: string) => [cs("m1", [cu("t1")]), cfail(w)], later: { "a carried value (hook output)": (v: string) => [cf("system", { subtype: "hook_response", hook_id: "h1", hook_name: "x", hook_event: "Stop", output: v, stdout: "", stderr: "" })], "a tool's _meta (of the failed call)": null, "the original, on request": (v: string) => [cf("made_up", { note: v })] }, meta: (w: string, v: string) => [cs("m1", [cu("t1")]), cfail(w, { tool_use_result: { content: [{ type: "text", text: w }], _meta: { note: v } } })] },
    ADK: { make: (o: Obj) => createAdkNormalizer({ invokeId: "i", ...o }), fail: (w: string) => [afail(w)], later: { "a carried value (customMetadata)": (v: string) => [ae("e2", { content: { role: "model", parts: [{ text: "x" }] }, customMetadata: { note: v } })], "a tool's _meta": (v: string) => [ae("e2", { content: { role: "model", parts: [{ functionCall: { id: "c1", name: "pay", args: {} } }] } }), ae("e3", { content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response: { content: [{ type: "text", text: "ok" }], _meta: { note: v } } } }] } })], "the original, on request": (v: string) => [ae("e2", { content: { role: "model", parts: [{ zzNew: { note: v } }] } })] } },
    OpenAI: { make: (o: Obj) => createOpenaiNormalizer({ invokeId: "i", hostCompletion: true, ...o }), fail: ofail, later: { "a carried value (a result's caller)": (v: string) => [...oresp("r2", [ofc]), oout({}, { caller: { type: "program", callerId: v } })], "the original, on request": (v: string) => [or({ type: "response.zz_new", note: v })] }, meta: (w: string, v: string) => oresp("r1", [{ type: "mcp_call", id: "mc1", server_label: "s", name: "look", arguments: "{}", output: null, error: w, status: v }]) },
    Pi: { make: (o: Obj) => createPiNormalizer({ invokeId: "i", ...o }), fail: pfail, later: { "a carried value (deferred.provider)": (v: string) => pt(pm([{ type: "text", text: "x" }], "deferred", { deferred: { provider: v } })), "a tool's _meta": (v: string) => [...pt(pm([{ type: "toolCall", id: "c1", name: "pay", arguments: {} }], "toolUse")), { type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: v, content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 } }], "the original, on request": (v: string) => [{ type: "zz_new", note: v }] }, meta: (w: string, v: string) => [{ type: "agent_start" }, ...pt(pm([], "error", { errorMessage: w, rawStopReason: v }))] },
    "AI SDK": { make: (o: Obj) => createVercelNormalizer({ invokeId: "i", ...o }), fail: vfail, later: { "a carried value (providerMetadata)": (v: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "x" }, { type: "text-end", id: "t", providerMetadata: { p: { itemId: v } } }], "a carried value (a raw part)": (v: string) => [{ type: "raw", rawValue: { note: v } }], "a tool's _meta": (v: string) => [{ type: "tool-call", ...vc("c1", { dynamic: true, toolMetadata: { clientName: "s" } }) }, { type: "tool-result", ...vc("c1", { dynamic: true, toolMetadata: { clientName: "s" } }), output: { content: [{ type: "text", text: "ok" }], _meta: { note: v } } }], "the original, on request": (v: string) => [{ type: "zz-new", note: v }] } },
  };
  /** A text that has the form of a code tells nothing of a request: an app may read it elsewhere. */
  const codes = ["failed", "timeout", "http_503", "ECONNREFUSED", "q".repeat(24)];
  const words = ["q".repeat(25), "db.internal:5432", "https://ann:made-up-4711@host.example/x", "postgres://ann:made-up-4711@db.example/x", "/srv/app/pay.ts:41", "C:\\keys\\pay.pem", "X-Name:made-up", "token=made-up-4711", "name=made-up", "ann@host.example", "AKIAIOSFODNN7EXAMPLE", "The bill is not at ann.ex", "The bill 4711 can not be found at ann.example"];
  for (const [name, one] of Object.entries(places)) for (const [place, later] of Object.entries(one["later"] as Obj)) it(`${name}, ${place}: a text with the form of a code stays, and any other gives way to the fixed one`, () => {
    const make = (natives: Raw[], more: Raw = {}): string => JSON.stringify(drive(one["make"]({ ...(place.startsWith("the original") ? { carryOriginal: true } : {}), ...more }) as Normalizer, natives));
    const run = (text: string, value: string, more: Raw = {}): string => make(later === null ? one["meta"](text, value) : [...one["fail"](text), ...later(value)], more);
    const spelled = (text: string): string => JSON.stringify(text);
    // The place carries what is no copy, and there the failure's own text is replaced.
    expect(run("Another text of a failure.", "SEEN-7")).toContain("SEEN-7");
    expect(run("Another text of a failure.", "SEEN-7")).not.toContain("Another text");
    const wrong = { replaced: codes.filter((text) => !run(text, text).includes(spelled(text))), carried: words.filter((text) => run(text, text).includes(spelled(text).slice(1, -1))) };
    expect(wrong).toEqual({ replaced: [], carried: [] });
    expect(run("The bill is not at ann.ex", "The bill is not at ann.ex", { carryErrorText: true })).toContain("The bill is not at ann.ex");
  });
  /** Places that hold what the app itself wrote: there an equal text is the app's own. Where a package can't tell that, the rule above holds. */
  const appWritten: [string, string, (value: string) => Raw[], boolean][] = [
    ["Pi", "an app's own message", (note) => [{ type: "message_start", message: { role: "zzOwn", note, timestamp: 2 } }, { type: "message_end", message: { role: "zzOwn", note, timestamp: 2 } }], true],
    ["OpenAI", "a tool's _meta from the app's own data", (note) => [...oresp("r2", [ofc]), oout({ customData: { _meta: { note } } })], false],
  ];
  it.each(appWritten)("%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds", (name, _place, later, isKnown) => {
    const one = places[name] as Obj;
    const stays = (text: string): boolean => JSON.stringify(drive(one["make"]({}) as Normalizer, [...one["fail"](text), ...later(text)])).includes(JSON.stringify(text).slice(1, -1));
    expect(codes.filter((text) => !stays(text))).toEqual([]);
    const kept = words.filter(stays);
    expect(kept).toEqual(isKnown ? words : []);
  });
});
