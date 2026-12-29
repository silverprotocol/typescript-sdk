/**
 * package-runs.ts: each framework package with well-formed runs of its framework, for the tests that hold all packages
 * to one rule.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CarryOptions, JsonValue, Normalizer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import type { OddInputOptions } from "./odd-input.js";
import { readPiRecord } from "./pi-record.js";
import { splitHostCompleteMarker } from "./replay.js";

export interface PackageRuns extends OddInputOptions {
  create: (carry?: CarryOptions) => Normalizer;
}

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

/** Every framework package with the runs it is held to: its recordings, and what no recording holds. */
export const PACKAGES: Record<string, PackageRuns> = {
  "claude-agent-sdk": {
    create: (carry = {}) => createClaudeNormalizer({ ...carry, invokeId: "i" }),
    streams: recorded("claude"),
    later: (text) => [
      { type: "assistant", session_id: "s", parent_tool_use_id: null, uuid: "late", message: { id: "late", type: "message", role: "assistant", model: "m", content: [{ type: "text", text }], usage: {} } },
    ],
  },
  "google-adk": {
    create: (carry = {}) => createAdkNormalizer({ ...carry, invokeId: "i" }),
    streams: [...recorded("adk"), ...ADK_MORE],
    later: (text) => [{ id: "late", invocationId: "late", author: "a", content: { role: "model", parts: [{ text }] } }],
  },
  "openai-agents": {
    create: (carry = {}) => createOpenaiNormalizer({ ...carry, invokeId: "i" }),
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
    create: (carry = {}) => createPiNormalizer({ ...carry, invokeId: "i" }),
    // The events alone: a recorded line also holds the abort signal, which is no part of an event.
    streams: recorded("pi").map((lines) => lines.map((line) => readPiRecord(line)?.event ?? line)),
    later: (text) => natives(
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "assistant", api: "a", provider: "p", model: "m", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 } },
    ),
  },
  "vercel-ai": {
    create: (carry = {}) => createVercelNormalizer({ ...carry, invokeId: "i" }),
    streams: recorded("vercel"),
    later: (text) => natives(
      { type: "start-step", warnings: [] },
      { type: "text-start", id: "late" },
      { type: "text-delta", id: "late", text },
      { type: "text-end", id: "late" },
    ),
  },
};
