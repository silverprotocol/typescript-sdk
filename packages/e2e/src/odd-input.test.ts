/**
 * push() and flush() of every framework package, on input no framework should
 * send (see odd-input.ts). Held here for all packages at once: none may throw,
 * leave a gap in seq, let an error's text out, send an event that is not valid
 * AgJSON or go deaf to what comes next.
 *
 * Not held here: whether input that could not be read leaves a sign. That is a
 * known gap, not behaviour to rely on.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NORMALIZER_ERROR_MESSAGE, StreamAssembler, type AgEvent, type JsonValue, type Normalizer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { oddInputReport, type OddInputOptions } from "./odd-input.js";
import { readPiRecord } from "./pi-record.js";
import { splitHostCompleteMarker } from "./replay.js";

/** Generous: the run takes seconds, and many times that on a busy machine. */
const TIMEOUT = 240_000;
const CORPUS = join(import.meta.dirname, "..", "corpus");

function recorded(framework: string): JsonValue[][] {
  const file = `${framework}.native.json`;
  return readdirSync(CORPUS)
    .filter((scenario) => readdirSync(join(CORPUS, scenario)).includes(file))
    .map((scenario) => splitHostCompleteMarker(JSON.parse(readFileSync(join(CORPUS, scenario, file), "utf8")) as JsonValue[]).native);
}

// ── Members of an ADK event that no recording holds ──
const adkEvent = (parts: JsonValue[], rest: { [k: string]: JsonValue } = {}): JsonValue => ({ id: "e1", invocationId: "inv", author: "a", content: { role: "model", parts }, ...rest });
const ADK_MORE: JsonValue[][] = [
  [
    {
      id: "e1",
      invocationId: "inv",
      author: "a",
      content: {
        role: "model",
        parts: [
          { text: "t", partMetadata: { k: 1 }, speechMetadata: { speaker: "s" } },
          { functionCall: { id: "c", name: "f", args: { q: 1 }, willContinue: false } },
          {
            inlineData: { mimeType: "audio/pcm", data: "AA==", displayName: "d" },
            mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
            audioTranscription: { text: "t" },
            mediaProcessing: { mode: "m" },
          },
          { fileData: { fileUri: "u", mimeType: "image/png", displayName: "d" } },
        ],
      },
    },
    {
      id: "e2",
      invocationId: "inv",
      author: "a",
      content: {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c",
              name: "f",
              response: { error: "x", error_code: "E" },
              parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }],
              scheduling: "SILENT",
              willContinue: false,
            },
          },
        ],
      },
      actions: {
        requestedToolConfirmations: { c: { hint: "h", confirmed: false, payload: { a: 1 } } },
        requestedAuthConfigs: { d: { credentialKey: "k", authScheme: { type: "apiKey", in: "header", name: "X" } } },
        artifactDelta: { f: 1 },
        agentState: { a: 1 },
        setModelResponse: { a: 1 },
        skipSummarization: true,
        rewindBeforeInvocationId: "r",
        renderUiWidgets: [{ name: "w", code: "c" }],
        compaction: { startTimestamp: 1, endTimestamp: 2, compactedContent: { role: "model", parts: [{ text: "t" }] } },
      },
    },
  ],
  [
    { id: "e1", invocationId: "inv", author: "a", partial: true, content: { role: "model", parts: [{ text: "te" }] } },
    {
      id: "e2",
      invocationId: "inv",
      author: "a",
      turnComplete: true,
      finishReason: "SAFETY",
      modelVersion: "m",
      candidateIndex: 0,
      avgLogprobs: -0.1,
      logprobsResult: { topCandidates: [] },
      cacheMetadata: { cacheName: "c" },
      cacheCreationTokenCount: 1,
      liveSessionId: "s",
      goAway: { timeLeft: "5s" },
      liveSessionResumptionUpdate: { newHandle: "h", resumable: true },
      route: "r",
      isolationScope: "s",
      nodeInfo: { path: "p", outputFor: ["p"], messageAsOutput: true },
      content: { role: "model", parts: [{ text: "text" }] },
      safetyRatings: [{ category: "c", probability: "HIGH", score: 1, blocked: true }],
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 1,
        totalTokenCount: 2,
        cachedContentTokenCount: 1,
        thoughtsTokenCount: 1,
        toolUsePromptTokenCount: 1,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 1 }],
      },
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: "https://a.example", title: "t" } },
          { retrievedContext: { uri: "gs://b/f", title: "t", pageNumber: 1 } },
          { maps: { uri: "https://m.example", title: "t", placeId: "p" } },
          { image: { sourceUri: "https://s.example", imageUri: "https://i.example", title: "t" } },
        ],
        groundingSupports: [{ groundingChunkIndices: [0], confidenceScores: [1], segment: { startIndex: 0, endIndex: 4, text: "text" } }],
        searchEntryPoint: { renderedContent: "<p>s</p>" },
      },
      citationMetadata: { citations: [{ uri: "https://a.example", title: "t", startIndex: 0, endIndex: 4 }] },
      customMetadata: { k: 1 },
    },
  ],
  [
    {
      id: "e1",
      invocationId: "inv",
      author: "a",
      promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "c", probability: "HIGH", score: 1, blocked: true }] },
    },
    {
      id: "e2",
      invocationId: "inv",
      author: "a",
      customMetadata: {
        "a2a:response": {
          kind: "status-update",
          taskId: "t",
          contextId: "x",
          final: false,
          status: { state: "working", message: { role: "agent", messageId: "m", parts: [{ kind: "text", text: "w" }] } },
        },
      },
      content: { role: "model", parts: [{ text: "w", thought: true }] },
    },
    {
      id: "e3",
      invocationId: "inv",
      author: "a",
      content: {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "k",
              name: "adk_request_confirmation",
              args: { originalFunctionCall: { id: "c", name: "f", args: {} }, toolConfirmation: { hint: "h", confirmed: false } },
            },
          },
          { functionCall: { id: "k2", name: "adk_request_credential", args: { functionCallId: "d", authConfig: { credentialKey: "k" } } } },
        ],
      },
      longRunningToolIds: ["k", "k2"],
    },
  ],
  [
    adkEvent([
      { text: "t", thought: true, thoughtSignature: "s" },
      { functionCall: { id: "c", name: "f", args: {} } },
      { inlineData: { mimeType: "image/png", data: "AA==" } },
      { fileData: { fileUri: "u", mimeType: "image/png" } },
      { executableCode: { code: "c", language: "PYTHON" } },
      { codeExecutionResult: { outcome: "OUTCOME_OK", output: "o" } },
      { toolCall: { id: "t1" } },
      { toolResponse: { id: "t1" } },
      { text: "v", videoMetadata: { fps: 1 } },
      { futureThing: { value: 1 } },
    ]),
    adkEvent([{ functionResponse: { id: "c", name: "f", response: {}, parts: [] } }]),
  ],
  [
    adkEvent([{ text: "t" }], {
      partial: false,
      turnComplete: true,
      interrupted: false,
      finishReason: "STOP",
      usageMetadata: { promptTokenCount: 1 },
      longRunningToolIds: ["c"],
      groundingMetadata: {},
      citationMetadata: {},
      customMetadata: {},
      branch: "b",
      timestamp: 1,
      interactionId: "i",
      inputTranscription: { text: "in", finished: true },
      outputTranscription: { text: "out", finished: true },
      nodeInfo: {},
      output: {},
      actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {}, transferToAgent: "b", escalate: true, compaction: {}, endOfAgent: true },
    }),
  ],
  [adkEvent([{ text: "t" }], { errorCode: "E", errorMessage: "m" })],
];

/** Natives of different shapes in one list. */
const natives = (...list: JsonValue[]): JsonValue[] => list;
const response = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });

const PACKAGES: Record<string, OddInputOptions> = {
  "claude-agent-sdk": {
    create: () => createClaudeNormalizer({ invokeId: "i" }),
    streams: recorded("claude"),
    later: (text) => [
      { type: "assistant", session_id: "s", parent_tool_use_id: null, uuid: "late", message: { id: "late", type: "message", role: "assistant", model: "m", content: [{ type: "text", text }], usage: {} } },
    ],
  },
  "google-adk": {
    create: () => createAdkNormalizer({ invokeId: "i" }),
    streams: [...recorded("adk"), ...ADK_MORE],
    later: (text) => [{ id: "late", invocationId: "late", author: "a", content: { role: "model", parts: [{ text }] } }],
  },
  "openai-agents": {
    create: () => createOpenaiNormalizer({ invokeId: "i" }),
    streams: recorded("openai"),
    later: (text) => [
      { type: "raw_model_stream_event", data: { type: "response_started" } }, // the SDK sends it before each reply
      response({ type: "response.created", response: { id: "late", model: "m" } }),
      response({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "late_m", role: "assistant", status: "in_progress", content: [] } }),
      response({ type: "response.output_text.delta", item_id: "late_m", output_index: 0, content_index: 0, delta: text }),
      response({ type: "response.completed", response: { id: "late", status: "completed", output: [] } }),
    ],
  },
  pi: {
    create: () => createPiNormalizer({ invokeId: "i" }),
    // The events alone: a recorded line also holds the abort signal, which is no part of an event.
    streams: recorded("pi").map((lines) => lines.map((line) => readPiRecord(line)?.event ?? line)),
    later: (text) => natives(
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", api: "a", provider: "p", model: "m", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 } },
    ),
  },
  "vercel-ai": {
    create: () => createVercelNormalizer({ invokeId: "i" }),
    streams: recorded("vercel"),
    later: (text) => natives(
      { type: "start-step", warnings: [] },
      { type: "text-start", id: "late" },
      { type: "text-delta", id: "late", text },
      { type: "text-end", id: "late" },
    ),
  },
};

describe("odd input: push() and flush() hold in every framework package", () => {
  for (const [name, options] of Object.entries(PACKAGES)) {
    it(name, () => {
      const { places, problems } = oddInputReport(options);
      expect(places).toBeGreaterThan(90);
      expect(problems.slice(0, 20)).toEqual([]);
    }, TIMEOUT);
  }
});

describe("odd input: the check itself finds each fault", () => {
  it("the text of an error that the guard caught", () => {
    const say = (code: string) => () => {
      const a = new StreamAssembler();
      const push = (native: unknown): AgEvent[] => {
        const text = textOf(native);
        a.emit(typeof text === "string" ? { type: "error", message: text } : { type: "error", message: NORMALIZER_ERROR_MESSAGE, code });
        return a.drain();
      };
      return { push, flush: () => a.flush() };
    };
    expect(problemsOf(say("TypeError"))).toEqual([]);
    expect(problemsOf(say("Cannot read properties of null (reading 'type')"))).toContain(".text = null: an error's text is in an event");
  });

  const textOf = (native: unknown): unknown => {
    try {
      return (native as { text?: unknown }).text;
    } catch {
      return undefined;
    }
  };
  /** Says its input's text, and does `fault` when that is not a string. */
  const faulty = (fault: (a: StreamAssembler, value: unknown) => void, atFlush?: () => void): Normalizer => {
    const a = new StreamAssembler();
    return {
      push(native: unknown): AgEvent[] {
        const value = textOf(native);
        if (typeof value === "string") a.emitExt("test", "text", { text: value });
        else fault(a, value);
        return a.drain();
      },
      flush(): AgEvent[] {
        atFlush?.();
        return a.flush();
      },
    };
  };
  const problemsOf = (create: () => Normalizer): string[] => oddInputReport({ create, streams: [[{ text: "one" }]], later: (text) => [{ text }] }).problems;

  it("nothing, when there is none", () => {
    expect(problemsOf(() => faulty(() => {}))).toEqual([]);
  });

  it("a throw in push()", () => {
    const problems = problemsOf(() => faulty((_a, value) => void (value as { x: number }).x));
    expect(problems).toContain(".text = null: push() threw a TypeError");
    expect(problems).toContain(".text = revoked proxy: push() threw a TypeError");
  });

  it("a throw in flush()", () => {
    const create = (): Normalizer => {
      let broken = false;
      return faulty(() => { broken = true; }, () => { if (broken) throw new RangeError("x"); });
    };
    expect(problemsOf(create)).toContain(".text = number: flush() threw a RangeError");
  });

  it("a lost seq, an error's text, an event that is not valid, and a package gone deaf", () => {
    const gap = problemsOf(() => faulty((a) => { a.emitExt("test", "odd", {}); a.drain(); }));
    expect(gap).toContain(".text = number: seq has a gap or repeats");
    const leak = problemsOf(() => faulty((a, value) => {
      try {
        JSON.stringify(value);
      } catch (e) {
        a.emitExt("test", "odd", { message: String(e) });
      }
    }));
    expect(leak).toContain(".text = getter that throws: an error's text is in an event");
    const unfit = problemsOf(() => {
      let seq = 0;
      const one = (event: object): AgEvent[] => [{ ...event, seq: seq++ } as AgEvent];
      return { push: (native) => (typeof textOf(native) === "string" ? one({ type: "ext.test.text", text: textOf(native) }) : one({ type: "text.delta", id: "t", messageId: "m", delta: null })), flush: () => [] };
    });
    expect(unfit).toContain(".text = number: text.delta is not valid AgJSON");
    const deaf = problemsOf(() => {
      let off = false;
      const inner = faulty(() => { off = true; });
      return { push: (native) => { const events = inner.push(native); return off ? [] : events; }, flush: () => inner.flush() };
    });
    expect(deaf).toContain(".text = number: a later reply is lost");
  });
});
