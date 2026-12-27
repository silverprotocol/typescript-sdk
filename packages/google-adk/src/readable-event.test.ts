/**
 * An empty member of an ADK event, and one of a type the package does not read,
 * cost only themselves: the event maps as it would without them, and every event
 * that comes out fits the schema.
 *
 * ADK-Python writes null for every member it has no value for, unless told not to.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgEvent, JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";
import { readableEvent, UNKNOWN_NATIVE_MESSAGE } from "./unknown-native.js";

type Obj = { [k: string]: JsonValue };
const isObj = (v: JsonValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const EVENT_MEMBERS =
  "actions avgLogprobs branch cacheCreationTokenCount cacheMetadata citationMetadata content customMetadata errorCode errorMessage finishReason goAway groundingMetadata id inputTranscription interactionId interrupted isolationScope liveSessionId liveSessionResumptionUpdate logprobsResult longRunningToolIds modelVersion nodeInfo output outputTranscription partial route timestamp turnComplete usageMetadata".split(" ");
const ACTION_MEMBERS =
  "agentState artifactDelta compaction endOfAgent escalate renderUiWidgets requestedAuthConfigs requestedToolConfirmations rewindBeforeInvocationId setModelResponse skipSummarization stateDelta transferToAgent".split(" ");
const PART_MEMBERS =
  "audioTranscription codeExecutionResult executableCode fileData functionCall functionResponse inlineData mediaProcessing mediaResolution partMetadata speechMetadata text thought thoughtSignature toolCall toolResponse videoMetadata".split(" ");
const NESTED: { readonly [member: string]: readonly string[] } = {
  functionCall: ["id", "args", "partialArgs", "willContinue"],
  functionResponse: ["id", "parts", "scheduling", "willContinue"],
  inlineData: ["displayName"],
  fileData: ["displayName", "mimeType"],
  executableCode: ["id", "language"],
  codeExecutionResult: ["id", "output"],
};

/** The object with null for each of the names it does not hold. */
const filled = (o: Obj, names: readonly string[]): Obj => ({ ...Object.fromEntries(names.filter((n) => !(n in o)).map((n) => [n, null])), ...o });

/** An event as ADK-Python exports it by default: null for every member without a value. */
function withNulls(event: JsonValue): JsonValue {
  if (!isObj(event)) return event;
  const out = filled(event, EVENT_MEMBERS);
  if (isObj(out["actions"])) out["actions"] = filled(out["actions"], ACTION_MEMBERS);
  const content = out["content"];
  if (isObj(content) && Array.isArray(content["parts"])) {
    const parts = content["parts"].map((part) => {
      if (!isObj(part)) return part;
      const full = filled(part, PART_MEMBERS);
      for (const [name, members] of Object.entries(NESTED)) {
        const inner = full[name];
        if (isObj(inner)) full[name] = filled(inner, members);
      }
      return full;
    });
    out["content"] = { ...content, parts };
  }
  return out;
}

const isMarker = (e: JsonValue) => isObj(e) && e["type"] === "__host_complete__";
const run = (events: readonly JsonValue[]): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion: events.some(isMarker) });
  const out = [...events.flatMap((e) => n.push(e)), ...n.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success, `${e.type} fits the schema`).toBe(true);
  return out;
};
const signs = (out: AgEvent[]) => out.filter((e) => e.type === "error" && e.message === UNKNOWN_NATIVE_MESSAGE);
const others = (out: AgEvent[]) => out.filter((e) => !(e.type === "error" && e.message === UNKNOWN_NATIVE_MESSAGE)).map((e, seq) => ({ ...e, seq }));
const ev = (parts: JsonValue[], more: Obj = {}): Obj => ({ invocationId: "inv", author: "agent", content: { role: "model", parts }, ...more });
const last: Obj = { turnComplete: true, finishReason: "STOP" };
const call = ev([{ functionCall: { id: "c1", name: "look", args: {} } }]);

function recordings(): Array<[string, JsonValue[]]> {
  const corpus = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "e2e", "corpus");
  return readdirSync(corpus).flatMap((scenario): Array<[string, JsonValue[]]> => {
    if (!readdirSync(join(corpus, scenario)).includes("adk.native.json")) return [];
    const natives = JsonValue.parse(JSON.parse(readFileSync(join(corpus, scenario, "adk.native.json"), "utf8")));
    return Array.isArray(natives) ? [[scenario, natives]] : [];
  });
}

describe("an empty member is an absent one", () => {
  it("every recorded run maps the same with null for each member its events leave out", () => {
    const runs = recordings();
    expect(runs.length).toBeGreaterThan(20);
    for (const [scenario, events] of runs) {
      const nulls = events.map((e) => (isMarker(e) ? e : withNulls(e)));
      expect(JSON.stringify(nulls).split(":null").length, scenario).toBeGreaterThan(40);
      expect(run(nulls), scenario).toEqual(run(events));
    }
  });

  it("no agent is handed to when none is named", () => {
    const out = run([ev([{ text: "Hi." }], { ...last, actions: { transferToAgent: null, escalate: null } })]);
    expect(out.some((e) => e.type === "handoff")).toBe(false);
  });

  it("an empty entry of a list or a map keeps the place of the others", () => {
    const web = (n: number): Obj => ({ web: { uri: `https://${n}.example`, title: `${n}` } });
    const support: Obj = { groundingChunkIndices: [1], segment: { startIndex: 0, endIndex: 3, text: "Hi." } };
    const out = run([ev([{ text: "Hi." }, null], { ...last, groundingMetadata: { groundingChunks: [null, web(1)], groundingSupports: [support, null] } })]);
    const source = out.find((e) => e.type === "source" && JSON.stringify(e).includes("https://1.example"));
    const end = out.find((e) => e.type === "text.end");
    expect(source).toBeDefined();
    expect(Reflect.get(Object(Reflect.get(Object(end), "citations"))[0] ?? {}, "sourceIds")).toEqual([Reflect.get(Object(source), "sourceId")]);
    expect(signs(out)).toEqual([]);
  });

  it("a null that an app, a tool or the model wrote is a value, and stays", () => {
    const out = run([
      ev([{ functionCall: { id: "c1", name: "look", args: { a: null } } }]),
      ev([{ functionResponse: { id: "c1", name: "look", response: { b: null } } }], { actions: { stateDelta: { gone: null } }, customMetadata: { d: null } }),
    ]);
    const text = JSON.stringify(out);
    for (const kept of ['"input":{"a":null}', '"data":{"b":null}', '"patch":{"gone":null}', '"customMetadata":{"d":null}']) expect(text).toContain(kept);
  });
});

describe("a member of a type the package does not read is left out", () => {
  it.each<[string, Obj[], Obj[]]>([
    ["a confirmation's hint", [call, ev([], { actions: { requestedToolConfirmations: { c1: { hint: 5 } } } })], [call, ev([], { actions: { requestedToolConfirmations: { c1: {} } } })]],
    ["a call's id", [ev([{ functionCall: { id: ["x"], name: "look", args: {} } }])], [ev([{ functionCall: { name: "look", args: {} } }])]],
    ["a result's name", [call, ev([{ functionResponse: { id: "c1", name: 5, response: { a: 1 } } }])], [call, ev([{ functionResponse: { id: "c1", response: { a: 1 } } }])]],
    ["the search suggestions", [ev([{ text: "Hi." }], { ...last, groundingMetadata: { searchEntryPoint: { renderedContent: 5 } } })], [ev([{ text: "Hi." }], { ...last, groundingMetadata: { searchEntryPoint: {} } })]],
    ["a source's title", [ev([{ text: "Hi." }], { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: 5 } }] } })], [ev([{ text: "Hi." }], { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example" } }] } })]],
    ["a block's rating", [{ invocationId: "inv", promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "c", score: "high" }] } }], [{ invocationId: "inv", promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "c" }] } }]],
    ["a support's scores", [ev([{ text: "Hi." }], { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A" } }], groundingSupports: [{ groundingChunkIndices: [0], confidenceScores: ["x"], segment: { startIndex: 0, endIndex: 3, text: "Hi." } }] } })], [ev([{ text: "Hi." }], { ...last, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example", title: "A" } }], groundingSupports: [{ groundingChunkIndices: [0], segment: { startIndex: 0, endIndex: 3, text: "Hi." } }] } })]],
    ["the parts", [{ invocationId: "inv", content: { role: "model", parts: "x" } }], [{ invocationId: "inv", content: { role: "model" } }]],
  ])("%s: the event maps as without it, with one sign", (_label, odd, without) => {
    const out = run(odd);
    expect(signs(out)).toHaveLength(1);
    expect(others(out)).toEqual(run(without));
    expect(reduce(out).needsResync).toBe(false);
  });

  it.each([
    ["promptTokenCount", "inputTokens"],
    ["candidatesTokenCount", "outputTokens"],
    ["totalTokenCount", "totalTokens"],
    ["cachedContentTokenCount", "cacheReadTokens"],
    ["thoughtsTokenCount", "reasoningTokens"],
    ["toolUsePromptTokenCount", "toolUseInputTokens"],
  ])("a %s that is a text: the turn closes with the other counts, and raises no sign", (count, field) => {
    const usage: Obj = { promptTokenCount: 5, candidatesTokenCount: 6, totalTokenCount: 24, cachedContentTokenCount: 2, thoughtsTokenCount: 7, toolUsePromptTokenCount: 6 };
    const { [count]: _left, ...without } = usage;
    for (const odd of ["12", "x", [1], { a: 1 }, true] as JsonValue[]) {
      const out = run([ev([{ text: "Hi." }], { ...last, usageMetadata: { ...usage, [count]: odd } })]);
      expect(out).toEqual(run([ev([{ text: "Hi." }], { ...last, usageMetadata: without })]));
      const reported: unknown = Reflect.get(Object(out.find((e) => e.type === "turn.done")), "usage");
      if (field !== "outputTokens") expect(reported).not.toHaveProperty(field);
      expect(Object.keys(Object(reported)).length).toBeGreaterThan(4);
      expect(signs(out)).toEqual([]);
    }
  });

  it("a call without a name is carried as it came: the wire has no call without one", () => {
    for (const functionCall of [{ id: "c1", args: { a: 1 } }, { id: "c1", name: 5, args: { a: 1 } }] as Obj[]) {
      const out = run([ev([{ functionCall }])]);
      expect(out.some((e) => e.type === "tool.start")).toBe(false);
      expect(out.find((e) => e.type === "content.block")).toMatchObject({ block: { type: "provider-raw", raw: { functionCall } } });
    }
  });
});

describe("a request to the user that has no call id", () => {
  const request = (name: string, id: Obj): Obj => ({ functionCall: { name, args: { originalFunctionCall: { id: "c1", name: "look", args: {} }, functionCallId: "c1", message: "m" }, ...id } });
  it.each(["adk_request_confirmation", "adk_request_credential", "adk_request_input"])("%s: no question can be shown, and one sign says so", (name) => {
    for (const id of [{}, { id: null }, { id: "" }, { id: 5 }] as Obj[]) {
      const out = run([ev([request(name, id)])]);
      expect(out.some((e) => e.type === "hitl.ask"), JSON.stringify(id)).toBe(false);
      expect(signs(out), JSON.stringify(id)).toHaveLength(1);
    }
    const asked = run([ev([request(name, { id: "k1" })])]);
    expect(asked.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    expect(signs(asked)).toEqual([]);
    // Beside one that has an id, that one is still asked.
    const both = run([ev([request(name, { id: null }), request(name, { id: "k1" })])]);
    expect(both.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    expect(signs(both)).toHaveLength(1);
  });

  it("any other call without an id raises none: the package gives it one", () => {
    const out = run([ev([{ functionCall: { id: null, name: "look", args: {} } }])]);
    expect(out.some((e) => e.type === "tool.start")).toBe(true);
    expect(signs(out)).toEqual([]);
  });
});

describe("a part the package does not know", () => {
  it("still goes out as it came, a null inside it included; only its empty known members go", () => {
    const inner: Obj = { aFuturePart: { deep: null, list: [null, 1] } };
    const out = run([ev([{ ...filled(inner, PART_MEMBERS) }, "a text"], last)]);
    expect(out.flatMap((e) => (e.type === "content.block" ? [Reflect.get(Object(e.block), "raw")] : []))).toEqual([inner, "a text"]);
    expect(signs(out)).toEqual([]);
  });
});

describe("a node's info", () => {
  it("is carried without its empty members", () => {
    expect(run([ev([{ text: "Hi." }], { nodeInfo: { path: "a@1", outputFor: null } })])).toEqual(run([ev([{ text: "Hi." }], { nodeInfo: { path: "a@1" } })]));
  });
});

describe("readableEvent", () => {
  it("returns an event it can read as it is, and never changes its argument", () => {
    for (const [scenario, events] of recordings()) for (const event of events) expect(readableEvent(event).event, scenario).toBe(event);
    const event = ev([{ text: null, thought: 5 }, "x"], { usageMetadata: { promptTokenCount: "x" }, branch: null });
    const before = JSON.stringify(event);
    expect(readableEvent(event)).toEqual({ event: ev([{}, "x"], { usageMetadata: {} }), leftOut: true });
    expect(JSON.stringify(event)).toBe(before);
  });
});
