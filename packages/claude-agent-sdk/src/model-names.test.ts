// A model's name is a text like any other: no key in it goes out, wherever the name stands.
import { type AgEvent, AgUsage, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
// Made up, and put together here so that no scan takes it for a real one.
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const KEYS = [`sk-ant-api03-${LETTERS}0123456789ABCD`, `sk-ant-api03-0123456789${LETTERS}ABCD`];
const named = (key = "") => `gateway/${key}`;
const base = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
const usage = { input_tokens: 1, output_tokens: 1 };
const counts = (inputTokens: number): Json => ({ inputTokens, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 1, contextWindow: 9, maxOutputTokens: 9, costBasis: "list" });
const says = (model: string): Json => ({ type: "assistant", ...base, message: { id: "m1", type: "message", role: "assistant", model, content: [{ type: "text", text: "x" }], stop_reason: null, usage } });
const ends = (models: Json, more: Json = {}): Json => ({ type: "result", ...base, subtype: "success", is_error: false, num_turns: 1, result: "x", stop_reason: "end_turn", usage, total_cost_usd: 1, permission_denials: [], modelUsage: models, model_usage_since_last_result: models, ...more });
const ALL = { carryOriginal: true, carryErrorText: true, carryCost: true, carryAccountState: true, carryToolList: true, carrySessionSettings: true, carryAgentInstructions: true, carrySummary: true, carryDiagnostics: true };
const run = (frames: readonly Json[], options = {}): AgEvent[] => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  return [...frames.flatMap((one) => n.push(one)), ...n.flush()];
};
/** The names in every table of a result, in the order in which they go out. */
const tables = (events: readonly AgEvent[]): string[][] => events.flatMap((e) => (e.type === "ext.anthropic.result-meta" ? ["modelUsage", "modelUsageSinceLastResult"].map((name) => Object.keys(Object(Reflect.get(e, name)))) : []));
const byModel = (events: readonly AgEvent[]) => events.flatMap((e) => (e.type === "turn.done" || e.type === "turn.error" ? [AgUsage.parse(e.usage).byModel] : [])).at(-1);

describe("a model's name", () => {
  it.each([["by default", {}], ["with every option", ALL]])("holds no key, %s", (_, options) => {
    const models = Object.fromEntries(KEYS.map((key, i) => [named(key), counts(i + 1)]));
    const both: Json[] = [{}, { subtype: "error_during_execution", is_error: true, errors: ["x"] }];
    for (const more of both) {
      const out = JSON.stringify(run([says(named(KEYS[0])), ends(models, more)], options));
      for (const key of KEYS) expect(out).not.toContain(key);
    }
  });
  it("two that read alike without their keys keep their counts apart", () => {
    const models = Object.fromEntries(KEYS.map((key, i) => [named(key), counts(i + 1)]));
    expect(byModel(run([says("m"), ends(models)]))).toMatchObject({ "gateway/[removed]": { inputTokens: 1 }, "gateway/[removed] (2)": { inputTokens: 2 } });
  });
  it("that is really called like a cleaned one keeps its name", () => {
    const models = { [named(KEYS[0])]: counts(1), "gateway/[removed]": counts(2), [named(KEYS[1])]: counts(3) };
    expect(byModel(run([says("m"), ends(models)]))).toMatchObject({ "gateway/[removed]": { inputTokens: 2 }, "gateway/[removed] (2)": { inputTokens: 1 }, "gateway/[removed] (3)": { inputTokens: 3 } });
  });
  it("is the same in every table and in every later result, also where one of them holds fewer models", () => {
    const [a, b] = [named(KEYS[0]), named(KEYS[1])];
    const [one, two] = ["gateway/[removed]", "gateway/[removed] (2)"];
    const first = ends({ [a]: counts(1), [b]: counts(2) }, { model_usage_since_last_result: { [b]: counts(2) } });
    const second = ends({ [b]: counts(4), [a]: counts(1) }, { uuid: "u2", model_usage_since_last_result: { [b]: counts(2) } });
    const events = run([says("m"), first, { ...says("m"), uuid: "u3", message: { id: "m2", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "y" }], stop_reason: null, usage } }, second], ALL);
    expect(tables(events)).toEqual([[one, two], [two], [two, one], [two]]);
    expect(byModel(events)).toMatchObject({ [one]: { inputTokens: 1 }, [two]: { inputTokens: 4 } });
  });
  it("one that is really called like a numbered one keeps its name, also if it comes later", () => {
    const [a, b] = [named(KEYS[0]), named(KEYS[1])];
    const later = { ...says("m"), uuid: "u3", message: { id: "m2", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "y" }], stop_reason: null, usage } };
    const events = run([says("m"), ends({ [a]: counts(1), [b]: counts(2) }), later, ends({ [a]: counts(1), [b]: counts(2), "gateway/[removed] (2)": counts(3), "gateway/[removed]": counts(4) }, { uuid: "u2" })]);
    expect(byModel(events)).toMatchObject({ "gateway/[removed] (3)": { inputTokens: 1 }, "gateway/[removed] (4)": { inputTokens: 2 }, "gateway/[removed] (2)": { inputTokens: 3 }, "gateway/[removed]": { inputTokens: 4 } });
  });
  it("holds no key in the report of `/usage` either", () => {
    const report = { subscription_type: "max", session: { total_cost_usd: 1, model_usage: { [named(KEYS[0])]: counts(1), [named(KEYS[1])]: counts(2) } } };
    const out = JSON.stringify(run([{ ...says("m"), usage_report: report }, ends({})], ALL));
    expect(out).toContain("gateway/[removed] (2)");
    for (const key of KEYS) expect(out).not.toContain(key);
  });
  it("many that read alike are numbered in one pass, each with its own counts", () => {
    const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`gateway/sk-ant-api03-${LETTERS}${String(i).padStart(14, "0")}`, counts(i)]));
    const started = performance.now();
    const read = byModel(run([says("m"), ends(many)])) ?? {};
    expect(Object.keys(read)).toHaveLength(3000);
    expect(read["gateway/[removed] (3000)"]).toMatchObject({ inputTokens: 2999 });
    expect(performance.now() - started).toBeLessThan(10_000);
  });
  it("`__proto__` does no harm beside one that is cleaned", () => {
    const models: Json = JSON.parse(`{"__proto__":${JSON.stringify(counts(1))},${JSON.stringify(named(KEYS[0]))}:${JSON.stringify(counts(2))}}`);
    expect(Object.keys(byModel(run([says("m"), ends(models)])) ?? {})).toEqual(["gateway/[removed]"]);
  });
  it("without a key goes out as it came", () => {
    const names = ["claude-sonnet-5-5", "claude-opus-5-6[1m]", "us.anthropic.claude-opus-5-5-v1:0", "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123def456", "gateway/team-a/claude"];
    expect(Object.keys(byModel(run([says("m"), ends(Object.fromEntries(names.map((name) => [name, counts(1)])))])) ?? {})).toEqual(names);
  });
});
