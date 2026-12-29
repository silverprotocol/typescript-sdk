/**
 * The records of Google and ADK that go out whole: a member this version does not know
 * is told by its name alone, wherever it stands. With `carryOriginal` it stays in its
 * place, less known forms of keys and the words of a failure. What Google
 * and ADK declare stays byte for byte, and so do what Gemini may need back and an app's data.
 */
import { AgEvent, type JsonValue, REQUEST_FAILED } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const WORD = "PLANTEDWORD";
const KEY = "AIzaSyD-MADEUP0123456789012345678901234";
/** A text that the rules for keys would change: in a declared member it has to stay. */
const TEXT = `token=${KEY}`;

const ev = (extra: Obj): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts: [{ text: "Hi." }] }, ...extra });
const part = (extra: Obj): Obj => ev({ content: { role: "model", parts: [extra] } });
const call = part({ functionCall: { id: "c", name: "f", args: {} } });
const spoken = { text: TEXT, finished: true, languageCode: "de", speakerLabel: "s", startOffset: "0s", endOffset: "1s", words: [{ word: TEXT, startOffset: "0s", endOffset: "1s" }] };
const summary: Obj = { role: "model", parts: [{ text: TEXT }, { functionCall: { id: "c", name: "f", args: { q: TEXT } } }] };

/** Each record with its declared members, the natives that hold it, and where a carry has it. */
const RECORDS: Array<[string, Obj, (record: Obj) => Obj[], string]> = [
  ["citationMetadata", { citations: [{ startIndex: 0, endIndex: 1, uri: `https://a.example/?${TEXT}`, title: TEXT, license: "l", publicationDate: { year: 2026 } }] }, (r) => [ev({ citationMetadata: r })], "citationMetadata"],
  ["logprobsResult", { topCandidates: [{ candidates: [{ token: TEXT, tokenId: 1, logProbability: -1 }] }], chosenCandidates: [{ token: TEXT, tokenId: 1, logProbability: -1 }], logProbabilitySum: -1 }, (r) => [ev({ logprobsResult: r })], "logprobsResult"],
  ["cacheMetadata", { cacheName: TEXT, expireTime: 1, fingerprint: "f", invocationsUsed: 1, contentsCount: 1, createdAt: 1 }, (r) => [ev({ cacheMetadata: r })], "cacheMetadata"],
  ["nodeInfo", { path: "w@1/n@1", outputFor: ["w"], messageAsOutput: true }, (r) => [ev({ nodeInfo: r })], "nodeInfo"],
  ["compaction", { startTimestamp: 1, endTimestamp: 2, compactedContent: summary }, (r) => [ev({ actions: { compaction: r } })], "compaction"],
  ["widget", { id: "w", provider: "mcp", payload: { x: TEXT } }, (r) => [ev({ actions: { renderUiWidgets: [r] } })], "renderUiWidgets"],
  ["audioTranscription", spoken, (r) => [part({ inlineData: { data: "AA==", mimeType: "audio/wav" }, audioTranscription: r })], "audioTranscription"],
  ["videoMetadata", { startOffset: "0s", endOffset: "1s", fps: 1 }, (r) => [part({ text: "a", videoMetadata: r })], "videoMetadata"],
  ["speechMetadata", { speaker: "s", style: "s" }, (r) => [part({ text: "a", speechMetadata: r })], "speechMetadata"],
  ["mediaResolution", { level: "L", numTokens: 1 }, (r) => [part({ text: "a", mediaResolution: r })], "mediaResolution"],
  ["a result's extra parts", { inlineData: { data: "AA==", mimeType: "image/png", displayName: TEXT } }, (r) => [call, part({ functionResponse: { id: "c", name: "f", response: {}, parts: [r] } })], "parts"],
];
const UNKNOWN: Obj = { aFutureField: `${WORD} ${KEY}`, aFutureError: { message: `${WORD} ${KEY}` }, apiKey: "secret", deeper: { list: [`${WORD} ${KEY}`] } };

const run = (natives: Obj[], options: { carryErrorText?: boolean; carryOriginal?: boolean } = {}): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i", carrySummary: true, ...options });
  const out = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success, e.type).toBe(true);
  return out;
};
/** The notices, as `reason name`. */
const told = (out: AgEvent[]): string[] => out.flatMap((e) => (e.type === "ext.google.unparsed" ? [`${String(e["reason"])} ${String(e["name"])}`] : []));
const blocks = (out: AgEvent[]): string => JSON.stringify(out.flatMap((e) => (e.type === "content.block" ? [e.block] : [])));
/** The value with the unknown members put into each object of it, but for those in a list of names. */
function withUnknown(v: JsonValue, stop: ReadonlySet<string>): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withUnknown(x, stop));
  if (typeof v !== "object" || v === null) return v;
  return { ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stop.has(k) ? x : withUnknown(x, stop)])), ...UNKNOWN };
}
/** Plain values, and what is the conversation's or the app's. */
const STOP = new Set(["functionCall", "payload"]);

describe.each(RECORDS)("%s", (_name, record, natives, member) => {
  it("goes out byte for byte when it holds declared members only", () => {
    expect(blocks(run(natives(record)))).toContain(JSON.stringify(member === "renderUiWidgets" || member === "parts" ? [record] : record));
  });

  it("a member this version does not know does not go out, at every depth; its name is told once, and the declared ones stay", () => {
    const out = run([...natives(withUnknown(record, STOP) as Obj), ...natives(withUnknown(record, STOP) as Obj)]);
    expect(blocks(out)).not.toMatch(/aFuture|apiKey|deeper/);
    expect(blocks(run(natives(withUnknown(record, STOP) as Obj)))).toBe(blocks(run(natives(record))));
    expect(told(out).filter((name) => name.endsWith(".aFutureField")).length).toBeGreaterThan(0);
    expect(new Set(told(out)).size).toBe(told(out).length);
    expect(JSON.stringify(out)).not.toContain(WORD);
  });

  it("with carryOriginal it stays, without a key, in every event that has it", () => {
    const wire = blocks(run(natives(withUnknown(record, STOP) as Obj), { carryOriginal: true }));
    expect(wire).toContain("aFutureField");
    expect(wire).toContain(`${WORD} [removed]`);
    expect(wire).toContain(REQUEST_FAILED);
    expect(wire).not.toContain("secret");
    // The key is left in declared members only, as often as they have it.
    const count = (text: string): number => text.split(KEY).length - 1;
    expect(count(wire)).toBe(count(blocks(run(natives(record)))));
    for (const value of Object.values(record)) if (typeof value !== "object") expect(wire).toContain(JSON.stringify(value));
  });

  it("the words of a failure in such a member go out when the app asks for them", () => {
    const wire = blocks(run(natives(withUnknown(record, STOP) as Obj), { carryOriginal: true, carryErrorText: true }));
    expect(wire).not.toContain(REQUEST_FAILED);
    expect(wire).toContain(WORD);
  });
});

describe("a declared member that holds another type than declared", () => {
  /** A record with the given value in place of each plain one, at every depth. */
  const replaced = (value: unknown, by: unknown): unknown =>
    Array.isArray(value) ? value.map((v) => replaced(v, by)) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaced(v, by)])) : by;

  it.each([
    ["nodeInfo", { path: "w.a", outputFor: ["w"], messageAsOutput: true }, (r: Obj) => [ev({ nodeInfo: r })]],
    ["citationMetadata", { citations: [{ uri: "https://a.example", publicationDate: { year: 2026 } }] }, (r: Obj) => [ev({ citationMetadata: r })]],
    ["videoMetadata", { fps: 1, startOffset: "1s" }, (r: Obj) => [part({ text: "a", videoMetadata: r })]],
    ["renderUiWidgets", { id: "w", provider: "mcp" }, (r: Obj) => [ev({ actions: { renderUiWidgets: [r] } })]],
  ] as [string, Obj, (r: Obj) => Obj[]][])("%s: an object, also in a list, does not go out", (_name, record, natives) => {
    for (const by of [{ ...UNKNOWN }, ["a", { ...UNKNOWN }]]) {
      const plain = run(natives(replaced(record, by) as Obj));
      expect(JSON.stringify(plain)).not.toContain(WORD);
      expect(told(plain).some((name) => name.startsWith("malformed "))).toBe(true);
      const wire = JSON.stringify(run(natives(replaced(record, by) as Obj), { carryOriginal: true }));
      expect(wire).toContain(`${WORD} [removed]`);
      expect(wire).not.toContain(KEY);
    }
    // A plain value of another type, and a list of them, stay.
    for (const by of [TEXT, [TEXT, 1, null], 7]) expect(JSON.stringify(run(natives(replaced(record, by) as Obj)))).toContain(JSON.stringify(by));
  });

  it("one word: the word stays, an object in its place does not go out", () => {
    expect(blocks(run([part({ text: "a", mediaProcessing: "STATIC" })]))).toContain('"mediaProcessing":"STATIC"');
    const out = run([part({ text: "a", mediaProcessing: { ...UNKNOWN } })]);
    expect([blocks(out), told(out)]).toEqual(["[]", ["malformed mediaProcessing"]]);
    const wire = blocks(run([part({ text: "a", mediaProcessing: { ...UNKNOWN } })], { carryOriginal: true }));
    expect(wire).toContain(`${WORD} [removed]`);
    expect(wire).not.toContain(KEY);
  });

  it("a widget's payload is data of the app and stays as it came", () => {
    const payload = { x: TEXT, ...UNKNOWN };
    expect(blocks(run([ev({ actions: { renderUiWidgets: [{ id: "w", provider: "mcp", payload }] } })]))).toContain(JSON.stringify(payload));
  });
});

describe("two events with the same new member", () => {
  const two = ["one", "two"].map((value) => ev({ citationMetadata: { citations: [{ title: "t", aFutureField: value }] } }));

  it("by default its name is told once and no value goes out; with carryOriginal both values do", () => {
    const names = run(two);
    expect([told(names), /"one"|"two"/.test(JSON.stringify(names))]).toEqual([["unknown citationMetadata.citations.aFutureField"], false]);
    const whole = run(two, { carryOriginal: true });
    expect(told(whole)).toEqual(told(names));
    for (const value of ["one", "two"]) expect(blocks(whole)).toContain(`{"title":"t","aFutureField":"${value}"}`);
  });

  it("an object in place of a plain value of the event does not go out, and an app's own route does", () => {
    const out = run([ev({ branch: { x: WORD }, interactionId: { x: WORD }, route: { x: "own" } })]);
    expect(JSON.stringify(out)).not.toContain(WORD);
    expect(told(out).sort()).toEqual(["malformed branch", "malformed interactionId"]);
    expect(blocks(out)).toContain('"route":{"x":"own"}');
  });
});

describe("the versions of stored files", () => {
  const files = (artifactDelta: JsonValue): Obj[] => [ev({ actions: { artifactDelta, setModelResponse: { x: 1 } } })];

  it("a number goes out with the app's own name for the file; a text and an object do not, and no notice tells the name", () => {
    const out = run([...files({ "a.txt": 1, "b.txt": `${WORD} ${KEY}`, "c.txt": { ...UNKNOWN }, "d.txt": 0, "e.txt": null }), ...files({ "f.txt": WORD })]);
    expect(blocks(out)).toContain('{"artifactDelta":{"a.txt":1,"d.txt":0},"setModelResponse":{"x":1}}');
    expect(JSON.stringify(out)).not.toMatch(/PLANTEDWORD|AIza|b\.txt|c\.txt|e\.txt|f\.txt/);
    expect(told(out)).toEqual(["malformed artifactDelta"]);
    expect(told(run(files([WORD])))).toEqual(["malformed artifactDelta"]);
    expect(told(run(files({ "a.txt": 1 })))).toEqual([]);
  });

  it("with carryOriginal they stay in their place, less known forms of keys", () => {
    const out = run(files({ "b.txt": `${WORD} ${KEY}`, "a.txt": 1, "c.txt": { deep: [WORD] } }), { carryOriginal: true });
    expect(blocks(out)).toContain(`{"artifactDelta":{"b.txt":"${WORD} [removed]","a.txt":1,"c.txt":{"deep":["${WORD}"]}}`);
    expect(told(out)).toEqual(["malformed artifactDelta"]);
  });
});

describe("the token counts by modality of a Live session", () => {
  const report = (one: Obj): Obj => ev({ content: undefined as unknown as JsonValue, usageMetadata: { promptTokenCount: 1, responseTokenCount: 2, totalTokenCount: 3, promptTokensDetails: [{ modality: "TEXT", tokenCount: 1, ...one }], responseTokensDetails: [{ modality: "AUDIO", tokenCount: 2, ...one }] } });
  const live = ev({ liveSessionResumptionUpdate: { newHandle: "h" } });
  const details = (out: AgEvent[]): string => JSON.stringify(out.filter((e) => e.type === "message.metadata"));

  it("an unknown member of one does not go out, and its name is told", () => {
    const clean = run([live, report({})]);
    expect(details(clean)).toContain('{"promptTokensDetails":[{"modality":"TEXT","tokenCount":1}],"responseTokensDetails":[{"modality":"AUDIO","tokenCount":2}]}');
    const out = run([live, report({ aFutureField: `${WORD} ${KEY}` })]);
    expect(JSON.stringify(out)).not.toMatch(/PLANTEDWORD|AIza/);
    expect(told(out)).toEqual(["unknown promptTokensDetails.aFutureField", "unknown responseTokensDetails.aFutureField"]);
    const kept = details(run([live, report({ aFutureField: `${WORD} ${KEY}` })], { carryOriginal: true }));
    expect(kept).toContain(`"aFutureField":"${WORD} [removed]"`);
  });
});

describe("what is never changed", () => {
  it("Gemini's own tool calls and results, which it may need back, with a signature", () => {
    const parts: Obj[] = [
      { toolCall: { id: "t", toolType: "GOOGLE_SEARCH_WEB", args: { q: TEXT }, ...UNKNOWN }, thoughtSignature: `sk-${"a1B2".repeat(20)}` },
      { toolResponse: { id: "t", toolType: "GOOGLE_SEARCH_WEB", response: { found: TEXT, error: TEXT }, ...UNKNOWN }, thoughtSignature: `sk-${"a1B2".repeat(20)}` },
    ];
    for (const { thoughtSignature, ...p } of parts) {
      const out = blocks(run([part({ ...p, thoughtSignature: thoughtSignature ?? null })]));
      expect(out).toContain(JSON.stringify(p));
      expect(out).toContain(JSON.stringify({ google: { thoughtSignature } })); // beside it, unchanged
    }
  });

  it("an app's own data", () => {
    const own = { x: TEXT, ...UNKNOWN };
    const wire = JSON.stringify(run([ev({ customMetadata: own, output: own }), ev({ actions: { agentState: own, setModelResponse: own } }), part({ text: "a", partMetadata: own })]));
    expect(wire.split(JSON.stringify(own)).length - 1).toBe(5);
  });
});

describe("what is carried because it can't be mapped, and the two forms of ADK's own", () => {
  const more: Obj = { aFutureField: `${WORD} ${KEY}` };
  const reply = (functionResponse: Obj): Obj => part({ functionResponse });
  const report = { response_type: "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN", error_type: "E", error_details: "d", retry_count: 1, reflection_guidance: "g" };
  const cases: [string, string, (more: Obj) => Obj[]][] = [
    ["a call without a name", "functionCall.aFutureField", (odd) => [part({ functionCall: { id: "c", args: { x: TEXT }, ...odd } })]],
    ["an image without its data", "inlineData.aFutureField", (odd) => [part({ inlineData: { mimeType: "image/png", ...odd } })]],
    ["a file without its address", "fileData.aFutureField", (odd) => [part({ fileData: { mimeType: "a/b", ...odd } })]],
    ["code without its text", "executableCode.aFutureField", (odd) => [part({ executableCode: { language: "PYTHON", ...odd } })]],
    ["a second result", "functionResponse.aFutureField", (odd) => [call, reply({ id: "c", name: "f", response: {} }), reply({ id: "c", name: "f", response: { x: TEXT }, ...odd })]],
    ["the call that a question for a yes is about", "functionCall.aFutureField", (odd) => [ev({ longRunningToolIds: ["k"], content: { role: "model", parts: [{ functionCall: { id: "k", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c", name: "f", args: { x: TEXT }, ...odd }, toolConfirmation: { hint: "?", confirmed: false } } } }] } })]],
    ["the report of ADK's retry plugin", "retryReport.aFutureField", (odd) => [call, reply({ id: "c", name: "f", response: { ...report, ...odd } })]],
  ];

  it.each(cases)("%s: a member that nobody knows does not go out, and its name is told", (_name, name, natives) => {
    const [without, out] = [run(natives({})), run(natives(more))];
    expect(told(out).filter((one) => !told(without).includes(one))).toEqual([`unknown ${name}`]);
    expect(JSON.stringify(out)).not.toContain(WORD);
    const rest = (events: AgEvent[]): unknown[] => events.filter((e) => e.type !== "ext.google.unparsed" && e.type !== "error").map(({ seq: _, ...e }) => e); // an event with a member that nobody knows says so with an `error` as well
    expect(rest(out)).toEqual(rest(without));
    expect(JSON.stringify(run(natives(more), { carryOriginal: true }))).toContain(`${WORD} [removed]`);
  });
});
