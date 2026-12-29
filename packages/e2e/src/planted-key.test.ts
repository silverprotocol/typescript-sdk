/**
 * Every framework package, on a key where nobody expects one, and on many long texts in one event (see planted-key.ts).
 */
import { describe, expect, it } from "vitest";
import { type CarryOptions, type JsonValue, type Normalizer, publicErrorText, publicNative, StreamAssembler, toJsonValueSafe } from "@silverprotocol/core";
import { CARRY_ALL } from "./carry-all.js";
import { PACKAGES } from "./package-runs.js";
import { changedIds, changedSeals, longPieces, plantedKeys } from "./planted-key.js";

const TIMEOUT = 600_000;
const EVERYTHING = { ...CARRY_ALL, carryOriginal: true } as CarryOptions;

/**
 * Where a framework holds what the app, a tool, the model or a person wrote. That goes out as it is, and what is in it is
 * theirs to guard. Every other place is a framework's or a provider's own, and no key of a known form comes out of it.
 * A new line here needs the reason why the content is not the framework's.
 */
const CONTENT: Record<string, readonly RegExp[]> = {
  "claude-agent-sdk": [
    /<tool_use>\.input/, // the model wrote the call
    /\.deferred_tool_use\.input/, // the same call, while it waits
    /\.tool_use_result\.(?:structuredContent|_meta|resourceLinks)/, // the tool's result
  ],
  "google-adk": [
    /\.functionCall\.args/, // the model wrote the call
    /\.functionResponse\.response/, // the tool's result
    /^\.actions\.(?:stateDelta|agentState)/, // the app's state
    /^\.actions\.requestedToolConfirmations\.\w+\.payload/, // what the tool asks the person
    /^\.actions\.setModelResponse/, // the model's answer in the app's form
    /^\.output/, // the result of the app's workflow
    /\.partMetadata/, // the app put it on the part
    /^\.customMetadata/, // the app put it on the event
    /\.(?:toolCall|toolResponse)$/, // a tool that Google runs: Gemini needs both back as they were
  ],
  "openai-agents": [
    /<tool_call_output_item>\.customData\.(?:structuredContent|_meta)/, // the tool's result
    /<web_search_call>\.action/, // the model wrote the search
  ],
  pi: [/<toolCall>\.arguments/], // the model wrote the call
  "vercel-ai": [
    /^<tool-call>\.input/, // the model wrote the call
    /^<tool-result>\.output/, // the tool's result
    /^<tool-(?:result|error)>\.input/, // the arguments that the call ran with: the model wrote them, or a person in its place
  ],
};

/** Ids that a package leaves out when they have the form of a key. Nothing else in the run names them, and a changed one would lead
 *  nowhere, or make the next request fail. */
const LEFT_OUT: { readonly [name: string]: RegExp } = {
  pi: /<assistant>\.responseId$/,
  "vercel-ai": /^<(?:tool-call|tool-result|reasoning-start|reasoning-end)>\.providerMetadata\.openai\.itemId$|^<finish-step>\.(?:response\.id|providerMetadata\.openai\.responseId)$|^<custom>\.providerMetadata\.anthropic\.id$/,
};

for (const [name, { create, streams }] of Object.entries(PACKAGES)) {
  describe(name, { timeout: TIMEOUT }, () => {
    const content = CONTENT[name]!;
    it.each([["as it comes", {}], ["with every option on", EVERYTHING]] as const)("lets no planted key out, %s", (_, carry) => {
      const { places, out } = plantedKeys({ create, streams, carry, content });
      expect(places).toBeGreaterThan(50);
      expect(out).toEqual([]);
    });
    it("reads many long texts of one event only up to the limit", () => {
      const { read, beyond } = longPieces({ create, streams, carry: EVERYTHING, content });
      // Of the OpenAI package's objects that can go out with a new member, none stands in a recording.
      if (name !== "openai-agents") expect(read).toBeGreaterThan(0);
      expect(beyond).toEqual([]);
    });
    it("passes on what a provider sealed, byte for byte", () => {
      for (const carry of [{}, EVERYTHING]) {
        for (const form of ["one run of letters", "a record as JSON"] as const) {
          const { places, changed } = changedSeals({ create, streams, carry, form });
          expect(places.length).toBeGreaterThan(0);
          expect(changed, form).toEqual([]);
        }
      }
    });
    it("never masks an id that has the form of a key", () => {
      const { places, changed, masked } = changedIds({ create, streams, carry: {} });
      expect(places.length).toBeGreaterThan(0);
      expect(masked).toEqual([]);
      const leftOut = LEFT_OUT[name];
      expect(changed.filter((place) => leftOut?.test(place) !== true)).toEqual([]);
      if (leftOut !== undefined) expect(changed.length).toBeGreaterThan(0);
    });
    it("has a reason only for places that exist", () => {
      const names = plantedKeys({ create, streams, carry: {}, content: [] }).names;
      expect(content.filter((c) => !names.some((n) => c.test(n))).map(String)).toEqual([]);
    });
  });
}

describe("the check itself", () => {
  /** Passes every native on in a notice, cleaned by `clean`. */
  const passing = (clean: (v: JsonValue) => JsonValue) => (): Normalizer => {
    const a = new StreamAssembler();
    return {
      push(native) {
        a.emitExt("test", "native", { native: clean(toJsonValueSafe(native)) });
        return a.drain();
      },
      flush: () => a.flush(),
    };
  };
  const streams = [[{ type: "a", one: { two: [{ type: "b" }] } }]];
  const report = (clean: (v: JsonValue) => JsonValue) => ({ keys: plantedKeys({ create: passing(clean), streams, carry: {}, content: [] }).out, long: longPieces({ create: passing(clean), streams, carry: {}, content: [] }).beyond });
  it("finds nothing where core cleans the whole native", () => {
    expect(report((v) => publicNative(v, { carryErrorText: false }))).toEqual({ keys: [], long: [] });
  });
  it("finds a native that nobody cleaned, in every place", () => {
    const { keys, long } = report((v) => v);
    expect(keys.map((l) => l.split(" -> ")[0])).toEqual(["<a>", "<a>.one", "<a>.one.two[]<b>"]);
    expect(long).toHaveLength(3);
  });
  it("finds a sealed value that was cleaned like a text", () => {
    const sealed = [[{ type: "a", signature: "x".repeat(400) }]];
    const each = (v: JsonValue): JsonValue => ({ ...(v as { [k: string]: JsonValue }), signature: publicErrorText((v as { signature: string }).signature) });
    expect(changedSeals({ create: passing((v) => v), streams: sealed, carry: {}, form: "one run of letters" })).toEqual({ places: ["<a>.signature"], changed: [], masked: [] });
    expect(changedSeals({ create: passing(each), streams: sealed, carry: {}, form: "one run of letters" }).changed).toEqual(["<a>.signature"]);
  });
  it("finds an id that was cleaned like a text", () => {
    const run = [[{ type: "a", id: "msg_0123456789" }]];
    const each = (v: JsonValue): JsonValue => ({ ...(v as { [k: string]: JsonValue }), id: publicErrorText((v as { id: string }).id) });
    expect(changedIds({ create: passing((v) => v), streams: run, carry: {} })).toEqual({ places: ["<a>.id"], changed: [], masked: [] });
    expect(changedIds({ create: passing(each), streams: run, carry: {} })).toMatchObject({ changed: ["<a>.id"], masked: ["<a>.id"] });
  });
  it("takes a model's name for no id, and still finds a real one beside it", () => {
    const run = [[{ type: "a", modelId: "model-0123456789", responseId: "resp_0123456789" }]];
    const each = (v: JsonValue): JsonValue => Object.fromEntries(Object.entries(v as { [k: string]: string }).map(([k, x]) => [k, publicErrorText(x)]));
    expect(changedIds({ create: passing(each), streams: run, carry: {} })).toEqual({ places: ["<a>.responseId"], changed: ["<a>.responseId"], masked: ["<a>.responseId"] });
  });
  it("finds pieces that are cleaned one by one, each with a limit of its own", () => {
    const each = (v: JsonValue): JsonValue => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, each(x)])) : Array.isArray(v) ? v.map(each) : publicNative(v, { carryErrorText: false }));
    expect(report(each).long).toHaveLength(3);
  });
});
