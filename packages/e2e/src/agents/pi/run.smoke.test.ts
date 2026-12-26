/** The Pi capture agent without a key or a network: lazy start, the key gate per provider, and an unknown model. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { piKeyEnvVar, piProviderOf } from "./provider.js";
import { runPiCapture } from "./run.js";

const first = (input: Partial<Parameters<typeof runPiCapture>[0]>) => runPiCapture({ prompt: "x", mcpServers: {}, allowedTools: [], ...input })[Symbol.asyncIterator]().next();
afterEach(() => vi.unstubAllEnvs());

describe("runPiCapture", () => {
  it("the model id picks the provider and its key", () => {
    expect(["claude-haiku-5-5", "gemini-3.8-flash", "gpt-6.1-terra"].map((m) => [piProviderOf(m), piKeyEnvVar(m)])).toEqual([
      ["anthropic", "ANTHROPIC_API_KEY"],
      ["google", "GOOGLE_API_KEY"],
      ["openai", "OPENAI_API_KEY"],
    ]);
  });

  it("does nothing until iterated, then names the missing key", async () => {
    for (const model of ["claude-haiku-5-5", "gemini-3.8-flash", "gpt-6.1-terra"]) {
      vi.stubEnv(piKeyEnvVar(model), "");
      expect(() => runPiCapture({ prompt: "x", mcpServers: {}, allowedTools: [], model })).not.toThrow();
      await expect(first({ model })).rejects.toThrow(piKeyEnvVar(model));
    }
  });

  it("refuses a model Pi does not list, before any call", async () => {
    await expect(first({ model: "gpt-0", apiKey: "k" })).rejects.toThrow(/Pi has no openai model "gpt-0"/);
  });
});
