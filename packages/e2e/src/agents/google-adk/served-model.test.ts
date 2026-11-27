/**
 * The served-model preflight (served-model.ts): the id match, the assert, and
 * its wiring into the runAsync and workflow capture agents. No network: the
 * agents' `@google/genai` client is replaced by a stub that answers with a
 * chosen `modelVersion`, the way the service answered for a routed name on
 * 2026-10-27 (gemini-3.7-flash → gemini-3.8-flash).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const served = vi.hoisted(() => ({ modelVersion: "gemini-3.8-flash" as string | undefined, calls: [] as string[] }));

vi.mock("@google/genai", async (importOriginal) => {
  const real = await importOriginal<typeof import("@google/genai")>();
  class GoogleGenAI {
    models = {
      generateContent: async ({ model }: { model: string }) => {
        served.calls.push(model);
        return { modelVersion: served.modelVersion };
      },
    };
  }
  return { ...real, GoogleGenAI };
});

// Static on purpose, as in run.smoke.test.ts: the vendor SDK's cold load runs at collection.
import { ADK_CAPTURE_FALLBACK_MODEL, assertServedModel, isServedModel, type ServedModelProbe } from "./served-model.js";
import { resolveModel } from "../../capture-cli.js";
import { runAdkCapture } from "./run.js";
import { runAdkWorkflowCapture } from "./workflow.js";

const ORIGINAL_KEY = process.env["GOOGLE_API_KEY"];
afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env["GOOGLE_API_KEY"];
  else process.env["GOOGLE_API_KEY"] = ORIGINAL_KEY;
  served.modelVersion = "gemini-3.8-flash";
  served.calls.length = 0;
});

const answering =
  (modelVersion: unknown): ServedModelProbe =>
  async () =>
    // The probe's declared type is string | undefined; the guard must also hold for what the wire may send.
    JSON.parse(JSON.stringify({ modelVersion })) as { modelVersion?: string };

describe("isServedModel", () => {
  it.each([
    ["gemini-3.8-flash", "gemini-3.8-flash", true],
    ["models/gemini-3.8-flash", "gemini-3.8-flash", true],
    ["gemini-2.5-flash", "gemini-2.5-flash-001", true],
    ["gemini-3.7-flash", "gemini-3.8-flash", false],
    ["gemini-3.5-flash", "gemini-3.6-flash", false],
    ["gemini-3.8-flash", "gemini-3.8-flash-lite", false],
    ["gemini-3.8-flash", "gemini-3.8-flash-", false],
    ["gemini-3.8-flash", "gemini-3.8-flash-0x1", false],
    ["gemini-3.8-flash", "models/gemini-3.8-flash", false],
    ["gemini-3.8", "gemini-3.8-flash", false],
  ])("requested %s, served %s → %s", (requested, servedAs, expected) => {
    expect(isServedModel(requested, servedAs)).toBe(expected);
  });
});

describe("assertServedModel", () => {
  it("passes when the service answers under the requested name, and asks once for that name", async () => {
    const probe = vi.fn(answering("gemini-3.8-flash"));
    await expect(assertServedModel("gemini-3.8-flash", probe)).resolves.toBeUndefined();
    expect(probe.mock.calls).toEqual([["gemini-3.8-flash"]]);
  });

  it("throws on a routed name, naming both models", async () => {
    await expect(assertServedModel("gemini-3.7-flash", answering("gemini-3.8-flash"))).rejects.toThrow(
      "served-model preflight: requested gemini-3.7-flash but the service answered as gemini-3.8-flash",
    );
  });

  it.each([[undefined], [""], [42], [null]])("throws when modelVersion is %j: the served model is unknown", async (value) => {
    await expect(assertServedModel("gemini-3.8-flash", answering(value))).rejects.toThrow(
      "served-model preflight: the response for gemini-3.8-flash carries no modelVersion",
    );
  });

  it("lets the probe's own error through (a Live-only model's 400, an invalid key)", async () => {
    const boom: ServedModelProbe = async () => {
      throw new Error("400 only supports real-time bidirectional streaming");
    };
    await expect(assertServedModel("gemini-3.8-live", boom)).rejects.toThrow("400 only supports");
  });
});

describe("the capture agents run the preflight first", () => {
  const input = { prompt: "test", mcpServers: {}, allowedTools: [], apiKey: "test-key", model: "gemini-3.7-flash" };

  it("runAdkCapture fails on its first iteration when the model is routed, after asking for the requested model", async () => {
    await expect(runAdkCapture(input)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "requested gemini-3.7-flash but the service answered as gemini-3.8-flash",
    );
    expect(served.calls).toEqual(["gemini-3.7-flash"]);
  });

  it.each(["pause", "complete"] as const)("runAdkWorkflowCapture (%s) fails the same way", async (shape) => {
    await expect(runAdkWorkflowCapture(input, shape)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "requested gemini-3.7-flash but the service answered as gemini-3.8-flash",
    );
    expect(served.calls).toEqual(["gemini-3.7-flash"]);
  });

  it("the preflight asks for the agents' fallback model when the input names none", async () => {
    const { model: _model, ...noModel } = input;
    served.modelVersion = "gemini-3.9-flash";
    await expect(runAdkCapture(noModel)[Symbol.asyncIterator]().next()).rejects.toThrow(`requested ${ADK_CAPTURE_FALLBACK_MODEL}`);
    expect(served.calls).toEqual([ADK_CAPTURE_FALLBACK_MODEL]);
  });

  it("the workflow agent's preflight asks for the same fallback model when the input names none", async () => {
    const { model: _model, ...noModel } = input;
    served.modelVersion = "gemini-3.9-flash";
    await expect(runAdkWorkflowCapture(noModel, "pause")[Symbol.asyncIterator]().next()).rejects.toThrow(`requested ${ADK_CAPTURE_FALLBACK_MODEL}`);
    expect(served.calls).toEqual([ADK_CAPTURE_FALLBACK_MODEL]);
  });

  it("the agents' fallback model is the capture CLI's adk default", () => {
    const saved = process.env["CAPTURE_MODEL"];
    delete process.env["CAPTURE_MODEL"];
    try {
      expect(resolveModel("adk")).toBe(ADK_CAPTURE_FALLBACK_MODEL);
    } finally {
      if (saved !== undefined) process.env["CAPTURE_MODEL"] = saved;
    }
  });

  it("the key gate still fires before the preflight: no key, no call", async () => {
    delete process.env["GOOGLE_API_KEY"];
    const { apiKey: _key, ...noKey } = input;
    await expect(runAdkCapture(noKey)[Symbol.asyncIterator]().next()).rejects.toThrow(/GOOGLE_API_KEY/);
    expect(served.calls).toEqual([]);
  });
});
