/**
 * `modelVersion` on a streamed response. From @google/adk 2.7.0 every chunk of
 * a streamed response has it, as the Live API's chunks did before. A partial
 * event carries it only when it differs from the value its turn last carried;
 * any other event always does.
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

describe("createAdkNormalizer — modelVersion on a streamed response", () => {
  it("carries it on the first chunk and on the closing event, whatever the number of chunks", () => {
    for (const n of [1, 2, 50]) {
      const out = drive([...words(n).map((w) => chunk(w, "model-a")), final(words(n).join(""), "model-a")]);
      expect(carried(out, "modelVersion"), `${n} chunks`).toEqual(["model-a", "model-a"]);
      expect(out.filter((e) => e.type === "text.delta"), `${n} chunks`).toHaveLength(n);
    }
  });

  it("a known form of a key or a login in a name does not go out, and a real name stays byte for byte", () => {
    const key = `AIza${"Sy0madeup".repeat(4)}`;
    for (const [name, secret] of [[`my-model ${key}`, key], ["my-model password=made-up-word", "made-up-word"], ["https://me:made-up-word@models.example/v1", "made-up-word"]] as const) {
      const out = drive([chunk("a", name), final("a", name)]);
      expect(JSON.stringify(out), name).not.toContain(secret);
      expect(JSON.stringify(carried(out, "modelVersion")), name).toContain("[removed]");
    }
    for (const name of [
      "gemini-3.8-flash", "models/gemini-3.8-flash-001", "projects/my-project/locations/us-central1/publishers/google/models/gemini-3.8-flash", "projects/123456789012/locations/us-central1/endpoints/1234567890123456789",
      "tunedModels/my-tuned-model-a1b2c3d4e5f6", "apigee/vertex_ai/v1beta/gemini-3.8-flash", "ft:gpt-4.1-mini-2025-04-14:my-org:custom-suffix:BxYz1234", "vendor/model-7b-instruct:free", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.vendor.model-v1:0", "gemma3:27b",
      "gpt-6.2-sol", "vendor/claude-haiku-5-5", "google.generative-ai:gemini-3.8-flash", "hf.co/some/Model-GGUF:Q4_K_M", "@cf/meta/llama-4-8b-instruct",
    ]) expect(carried(drive([chunk("a", name), final("a", name)]), "modelVersion")).toEqual([name, name]);
  });

  it("a stream cut short before its closing event still carries it", () => {
    expect(carried(drive([chunk("a", "model-a"), chunk("b", "model-a")]), "modelVersion")).toEqual(["model-a"]);
  });

  it("a chunk whose value differs from the one last carried carries it, and so does the first chunk of another turn", () => {
    expect(carried(drive([chunk("a", "model-a"), chunk("b", "model-b"), chunk("c", "model-b"), chunk("d", "model-a")]), "modelVersion")).toEqual(["model-a", "model-b", "model-a"]);
    expect(carried(drive([chunk("a", "model-a"), final("a", "model-a"), chunk("b", "model-a", { invocationId: "inv-2" })]), "modelVersion")).toEqual(["model-a", "model-a", "model-a"]);
  });

  it("compares by turn, not by agent or branch: a second agent's chunks on the same model do not repeat it, its closing event does", () => {
    const of = (agent: string): Obj => ({ author: agent, branch: `root.${agent}` });
    const out = drive([chunk("a", "model-a", of("one")), chunk("b", "model-a", of("two")), chunk("c", "model-a", of("one")), final("a", "model-a", { ...of("two"), finishReason: null })]);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(carried(out, "modelVersion")).toEqual(["model-a", "model-a"]);
    expect(carried(out, "branch")).toEqual(["root.one", "root.two", "root.one", "root.two"]);
  });

  it("compares by turn, not by invocation: a second turn of one invocation carries it again", () => {
    // A Live barge-in: the interrupted generation closes on its turnComplete, and the reply opens the next turn.
    const live = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "agent", ...extra });
    const out = drive([chunk("a", "model-a"), live({ interrupted: true }), live({ turnComplete: true }), chunk("b", "model-a")]);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(2);
    expect(carried(out, "modelVersion")).toEqual(["model-a", "model-a"]);
  });

  it("a non-partial event without a finishReason carries it, and a chunk after it in the same turn does not repeat it", () => {
    const call: Obj = { invocationId: "inv-1", author: "agent", partial: false, modelVersion: "model-a", content: { role: "model", parts: [{ functionCall: { id: "c1", name: "t", args: {} } }] } };
    expect(carried(drive([chunk("a", "model-a"), call]), "modelVersion")).toEqual(["model-a", "model-a"]);
    const out = drive([call, chunk("a", "model-a")]);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(carried(out, "modelVersion")).toEqual(["model-a"]);
  });

  it("an event that is not partial always carries it", () => {
    const live = (text: string): Obj => ({ invocationId: "inv-1", author: "agent", modelVersion: "model-a", outputTranscription: { text, finished: true } });
    expect(carried(drive([live("one"), live("two"), live("three")]), "modelVersion")).toEqual(["model-a", "model-a", "model-a"]);
  });

  it("a skipped value takes no other member of the chunk with it", () => {
    const out = drive([chunk("a", "model-a"), chunk("b", "model-a", { customMetadata: { note: "kept" } })]);
    expect(carried(out, "modelVersion")).toEqual(["model-a"]);
    expect(carried(out, "customMetadata")).toEqual([{ note: "kept" }]);
  });

  it("a stream without it carries none (negative control)", () => {
    expect(carried(drive([chunk("a", undefined), final("a", undefined)]), "modelVersion")).toEqual([]);
  });
});
