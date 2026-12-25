/**
 * run.knobs.test.ts — the `adkOutputSchema` and `adkContextCache` capture knobs,
 * offline: what runAdkCapture hands ADK's own LlmAgent and InMemoryRunner
 * constructors. Both constructors are recorded and the runner yields nothing
 * (no key, no network), so a knob that stops reaching ADK fails here, not in a
 * live capture that silently ran without it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdkCaptureInput } from "./run.js";

type Config = Record<string, unknown>;
const seen = vi.hoisted(() => ({ agent: [] as Record<string, unknown>[], runner: [] as Record<string, unknown>[] }));

vi.mock("./served-model.js", async (original) => ({ ...(await original<typeof import("./served-model.js")>()), assertServedModel: async () => undefined }));
vi.mock("@google/adk", async (original) => {
  const adk = await original<typeof import("@google/adk")>();
  return {
    ...adk,
    LlmAgent: class extends adk.LlmAgent {
      constructor(config: ConstructorParameters<typeof adk.LlmAgent>[0]) {
        super(config);
        seen.agent.push(config as unknown as Record<string, unknown>);
      }
    },
    InMemoryRunner: class {
      readonly appName = "app";
      readonly sessionService = { createSession: async () => ({ id: "s", userId: "user-1" }) };
      constructor(config: Record<string, unknown>) {
        seen.runner.push(config);
      }
      async *runAsync(): AsyncGenerator<never, void> {}
    },
  };
});

const { ADK_CONTEXT_CACHE, ADK_OUTPUT_SCHEMA, runAdkCapture } = await import("./run.js");

async function configsFor(knobs: Partial<AdkCaptureInput>): Promise<{ agent: Config; runner: Config }> {
  for await (const _ of runAdkCapture({ prompt: "x", mcpServers: [], apiKey: "test", model: "gemini-3.8-flash", ...knobs } as AdkCaptureInput)) void _;
  expect([seen.agent.length, seen.runner.length]).toEqual([1, 1]);
  return { agent: seen.agent[0]!, runner: seen.runner[0]! };
}

describe("runAdkCapture hands ADK the adkOutputSchema and adkContextCache knobs", () => {
  beforeEach(() => {
    seen.agent.length = 0;
    seen.runner.length = 0;
  });

  it("adkOutputSchema reaches the agent as an outputSchema that holds the scenario's fields and types, and sets nothing on the runner", async () => {
    const { agent, runner } = await configsFor({ adkOutputSchema: { answer: "string", score: "number", done: "boolean" } });
    const schema = agent["outputSchema"] as { safeParse(v: unknown): { success: boolean } };
    expect(schema.safeParse({ answer: "a", score: 1, done: true }).success).toBe(true);
    for (const wrong of [{ answer: 1, score: 1, done: true }, { answer: "a", score: "1", done: true }, { answer: "a", score: 1, done: "true" }, { answer: "a", score: 1 }])
      expect(schema.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
    expect(Object.keys(runner)).toEqual(["agent"]);
  });

  it("adkContextCache reaches the runner verbatim as contextCacheConfig, and sets nothing on the agent", async () => {
    const cache = { minTokens: 4096, ttlSeconds: 600, cacheIntervals: 3 };
    const { agent, runner } = await configsFor({ adkContextCache: cache });
    expect(runner["contextCacheConfig"]).toEqual(cache);
    for (const k of ["contextCacheConfig", "outputSchema"]) expect(k in agent, k).toBe(false);
  });

  it("with neither knob, neither constructor gets a key for it", async () => {
    const { agent, runner } = await configsFor({});
    expect("outputSchema" in agent).toBe(false);
    expect(Object.keys(runner)).toEqual(["agent"]);
  });

  it("the proof exports name the config paths the knobs drive", () => {
    expect([ADK_OUTPUT_SCHEMA, ADK_CONTEXT_CACHE]).toEqual(["LlmAgent.outputSchema", "Runner.contextCacheConfig"]);
  });
});
