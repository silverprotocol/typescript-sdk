/**
 * The model's name. `message.start` has the one of the event that opens the message. Another name, or one that
 * comes later in a message without one, is carried in a provider-raw block: by a partial event only when it
 * differs from the last one of its message, since from @google/adk 2.7.0 every chunk of a stream has it.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk" });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
}

/** The values a stream carries of one member, in provider-raw blocks, in order. */
const carried = (out: AgEvent[], member: string): unknown[] =>
  out.flatMap((e) => {
    const block: unknown = e.type === "content.block" ? Reflect.get(e, "block") : undefined;
    if (typeof block !== "object" || block === null || Reflect.get(block, "type") !== "provider-raw") return [];
    const raw: unknown = Reflect.get(block, "raw");
    return typeof raw === "object" && raw !== null && Object.hasOwn(raw, member) ? [Reflect.get(raw, member)] : [];
  });

const chunk = (text: string, modelVersion: string | undefined, extra: Obj = {}): Obj => ({
  invocationId: "inv-1",
  author: "agent",
  content: { role: "model", parts: [{ text }] },
  partial: true,
  ...(modelVersion !== undefined ? { modelVersion } : {}),
  ...extra,
});
const final = (text: string, modelVersion: string | undefined, extra: Obj = {}): Obj => chunk(text, modelVersion, { partial: false, finishReason: "STOP", ...extra });
const words = (n: number): string[] => Array.from({ length: n }, (_, i) => `w${i} `);

/** Each message with the name it starts with and the names carried in it. */
const named = (out: AgEvent[]): unknown[] =>
  out.flatMap((e) => (e.type === "message.start" ? [[e.model ?? null, ...carried(out.filter((x) => Reflect.get(x, "messageId") === e.id), "modelVersion")]] : []));

describe("createAdkNormalizer — the model's name", () => {
  it("is on the start of the message, once, whatever the number of chunks", () => {
    for (const n of [1, 2, 50]) {
      const out = drive([...words(n).map((w) => chunk(w, "model-a")), final(words(n).join(""), "model-a")]);
      expect(named(out), `${n} chunks`).toEqual([["model-a"]]);
      expect(out.filter((e) => e.type === "text.delta"), `${n} chunks`).toHaveLength(n);
    }
    expect(named(drive([chunk("a", "model-a"), chunk("b", "model-a")]))).toEqual([["model-a"]]); // cut short
  });

  it("another name in the same message is carried, also when the two take turns", () => {
    expect(named(drive([chunk("a", "model-a"), chunk("b", "model-b"), chunk("c", "model-b"), chunk("d", "model-a"), chunk("e", "model-b")]))).toEqual([["model-a", "model-b", "model-b"]]);
    const call = (id: string, modelVersion: string): Obj => ({ invocationId: "inv-1", author: "agent", modelVersion, content: { role: "model", parts: [{ functionCall: { id, name: "t", args: {} } }] } });
    expect(named(drive([call("c1", "model-a"), call("c2", "model-b"), call("c3", "model-a"), final("a", "model-b")]))).toEqual([["model-a", "model-b", "model-b"]]);
  });

  it("a known form of a key or a login in a name does not go out, and a real name stays byte for byte", () => {
    const key = `AIza${"Sy0madeup".repeat(4)}`;
    for (const [name, secret] of [[`my-model ${key}`, key], ["my-model password=made-up-word", "made-up-word"], ["https://me:made-up-word@models.example/v1", "made-up-word"]] as const) {
      for (const [first, second] of [[name, "model-b"], ["model-b", name]] as const) {
        const out = drive([chunk("a", first), chunk("b", second), final("ab", first)]);
        expect(JSON.stringify(out), name).not.toContain(secret);
        expect(JSON.stringify(named(out)), name).toMatch(/\[removed\]/);
        expect(JSON.stringify(named(out)), name).toContain('"model-b"');
      }
    }
    for (const name of [
      "gemini-3.8-flash", "models/gemini-3.8-flash-001", "projects/my-project/locations/us-central1/publishers/google/models/gemini-3.8-flash", "projects/123456789012/locations/us-central1/endpoints/1234567890123456789",
      "tunedModels/my-tuned-model-a1b2c3d4e5f6", "apigee/vertex_ai/v1beta/gemini-3.8-flash", "ft:gpt-4.1-mini-2025-04-14:my-org:custom-suffix:BxYz1234", "vendor/model-7b-instruct:free", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.vendor.model-v1:0", "gemma3:27b",
      "gpt-6.2-sol", "vendor/claude-haiku-5-5", "google.generative-ai:gemini-3.8-flash", "hf.co/some/Model-GGUF:Q4_K_M", "@cf/meta/llama-4-8b-instruct",
    ]) expect(named(drive([chunk("a", name), final("a", name)]))).toEqual([[name]]);
  });

  it("each message has the name of its own opening event, never one of another message", () => {
    const by = (author: string): Obj => ({ author, finishReason: null });
    expect(named(drive([final("a", "model-a", by("one")), final("b", "model-b", by("two")), final("c", undefined, by("three")), final("d", "model-a", by("four"))]))).toEqual([["model-a"], ["model-b"], [null], ["model-a"]]);
    // A message that opens without a name, after one with it: the name that comes later is carried, though it is the same.
    expect(named(drive([chunk("a", "model-a", { author: "one" }), final("a", "model-a", by("one")), chunk("b", undefined, { author: "two" }), chunk("c", "model-a", { author: "two" }), chunk("d", "model-a", { author: "two" })]))).toEqual([["model-a"], [null, "model-a"]]);
    // The next turn, and the next invocation.
    expect(named(drive([chunk("a", "model-a"), final("a", "model-a"), chunk("b", "model-b", { invocationId: "inv-2" })]))).toEqual([["model-a"], ["model-b"]]);
  });

  it("is on a Live message too, also when the session begins with an event about its connection", () => {
    const live = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "agent", ...extra });
    const handle = live({ liveSessionResumptionUpdate: { newHandle: "h", resumable: true } });
    const out = drive([handle, chunk("a", "model-a"), live({ interrupted: true }), live({ turnComplete: true }), chunk("b", "model-a"), chunk("c", "model-a")]);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(2);
    expect(named(out)).toEqual([["model-a"], ["model-a"]]);
  });

  it("a message that agents side by side may share has none, and each name is carried", () => {
    const of = (agent: string): Obj => ({ author: agent, branch: `root.${agent}` });
    const out = drive([chunk("a", "model-a", of("one")), chunk("b", "model-b", of("two")), chunk("c", "model-a", of("one"))]);
    expect(named(out)).toEqual([[null, "model-a", "model-b", "model-a"]]);
    expect(carried(out, "branch")).toEqual(["root.one", "root.two"]); // the chunks: run-place-chunks.test.ts
    // The package can't know that no second agent comes.
    expect(named(drive([chunk("a", "model-a", of("one")), chunk("b", "model-a", of("one"))]))).toEqual([[null, "model-a"]]);
    // Without a branch: the first agent's message was its own, the one after it is shared.
    expect(named(drive([chunk("a", "model-a", { author: "one" }), chunk("b", "model-b", { author: "two" }), chunk("c", "model-a", { author: "one" })]))).toEqual([["model-a"], [null, "model-b", "model-a"]]);
    // A summary after the parallel part has its own again.
    expect(named(drive([chunk("a", "model-a", of("one")), chunk("b", "model-b", of("two")), final("a", "model-a", { ...of("one"), finishReason: null }), final("b", "model-b", { ...of("two"), finishReason: null }), chunk("c", "model-c", { author: "three" })])).at(-1)).toEqual(["model-c"]);
  });

  it("agents one after the other each have their own", () => {
    expect(named(drive([chunk("a", "model-a", { author: "one" }), final("a", "model-a", { author: "one", finishReason: null }), chunk("b", "model-b", { author: "two" })]))).toEqual([["model-a"], ["model-b"]]);
  });

  it("a name left out takes no other member of the event with it", () => {
    const out = drive([chunk("a", "model-a"), chunk("b", "model-a", { customMetadata: { note: "kept" } })]);
    expect(named(out)).toEqual([["model-a"]]);
    expect(carried(out, "customMetadata")).toEqual([{ note: "kept" }]);
  });

  it("a stream without a name has none, and an empty one is none", () => {
    expect(named(drive([chunk("a", undefined), final("a", undefined)]))).toEqual([[null]]);
    expect(named(drive([chunk("a", ""), final("a", "")]))).toEqual([[null, "", ""]]);
  });
});
