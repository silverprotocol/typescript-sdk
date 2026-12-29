/**
 * types.ts — the shared CaptureRunInput contract every capture agent
 * implements (claude-agent-sdk, openai-agents-sdk, google-adk).
 *
 * Each agent's `run.ts` defines its own `runXCapture(input: CaptureRunInput):
 * AsyncIterable<JsonValue>` — the LLM/process boundary that yields the RAW
 * native event stream, unnormalized. capture.ts (the harness) is written
 * against THIS shared shape so it can dispatch to any of the three agents
 * without importing framework-specific types.
 *
 * The claude-agent-sdk agent (pre-existing) declares its own
 * structurally-identical `CaptureRunInput` in `claude-agent-sdk/run.ts` — left
 * untouched (frozen, smoke-tested) rather than migrated to import this file,
 * since TypeScript's structural typing makes the two interchangeable at every
 * call site that types against this shared shape.
 */
import type { JsonValue } from "@silverprotocol/core";
import type { HarmBlockThreshold, HarmCategory } from "@google/genai";
import type { StreamingMode } from "@google/adk";

export interface CaptureRunInput {
  /** The user prompt to run. */
  prompt: string;
  /**
   * Claude follow-up prompts (claude-agent-sdk only): streamed into the SAME
   * query() after each previous `result`, so one invoke yields one result per
   * prompt. Agents without the concept ignore it. See scenario.ts `followUps`.
   */
  followUpPrompts?: string[];
  /**
   * MCP servers to attach. Keys are server names; values carry the HTTP URL
   * and a bearer token used for the Authorization header.
   */
  mcpServers: Record<string, { url: string; bearer: string }>;
  /** Tool names that are auto-allowed without a permission prompt. */
  allowedTools: string[];
  /** Optional system prompt override. */
  systemPrompt?: string;
  /** Model ID. Each agent picks its own framework-appropriate default. */
  model?: string;
  /** Maximum number of agent turns. Each agent picks its own default. */
  maxTurns?: number;
  /** claude-agent-sdk only: the query's `maxBudgetUsd`. See scenario.ts `claudeLimits`. */
  maxBudgetUsd?: number;
  /** claude-agent-sdk only: the one shell command the run may start in the background. See scenario.ts `claudeBackgroundCommand`. */
  backgroundCommand?: string;
  /**
   * The provider API key. Falls back to the framework's own env var. Throws a
   * clear error at ITERATION time (not at import/call time — the boundary is
   * an async generator) when absent.
   */
  apiKey?: string;
  /** claude-agent-sdk only: the relay as an HTTPS proxy (parity/proxy.ts), which holds the real key. `apiKey` is a word then.
   *  `url` is for HTTPS_PROXY, `caFile` for NODE_EXTRA_CA_CERTS. */
  modelProxy?: { url: string; caFile: string };
  /** Optional abort signal — bridged into whatever cancellation primitive the
   *  underlying SDK requires. */
  abortSignal?: AbortSignal;
  /**
   * OpenAI tool-approval knob (openai-agents only; 82b3aae). "interrupt"
   * is leg 1: every MCP tool needs approval, the run stops on the first call, and
   * its serialized RunState goes to `onRunState`. "approve" / "reject" is a resume
   * leg: it rebuilds leg 1's RunState (`resumeRunState`) and gives that decision
   * to every pending approval. See scenario.ts `toolApproval`.
   */
  toolApproval?: "interrupt" | "approve" | "reject";
  /** A resume leg's input: the RunState string leg 1 handed to `onRunState` (openai only). */
  resumeRunState?: string;
  /** Leg 1 (toolApproval "interrupt"): receives the interrupted run's serialized RunState. */
  onRunState?: (serializedRunState: string) => void;
  /**
   * workspace#7: enable token-granular partial frames in the native stream.
   * Claude-only today (`includePartialMessages: true` on the Agent SDK query);
   * agents without a partials concept ignore it.
   */
  includePartialMessages?: boolean;
  /**
   * Gemini thinking knob (google-adk only today): maps to
   * `generateContentConfig.thinkingConfig { includeThoughts: true,
   * thinkingLevel }` on the LlmAgent; agents without a thinking-level concept
   * ignore it. Thought summaries are OFF by default on gemini-3.7-flash, so a
   * capture without this can never produce `thought: true` parts.
   */
  thinkingLevel?: "low" | "medium" | "high";
  /**
   * Claude thinking display (claude-agent-sdk only): sets the Agent SDK's
   * `thinking: { type: "adaptive", display }`. Agents without the concept ignore
   * it. See scenario.ts for why "summarized" is required for streamed thinking.
   */
  thinkingDisplay?: "summarized" | "omitted";
  /**
   * OpenAI reasoning summaries (openai-agents only): maps to the Agent's
   * `modelSettings.reasoning.summary`. Agents without the concept ignore it.
   * See scenario.ts for why the commentary capture needs it.
   */
  reasoningSummary?: "auto" | "concise" | "detailed";
  /** claude-agent-sdk only: a PreToolUse hook returns this permissionDecision
   *  for every tool call ("defer" parks it as the result's deferred_tool_use). */
  preToolUseDecision?: "defer" | "allow" | "deny";
  /** claude-agent-sdk only: resume this earlier session (the SDK's `resume`). */
  resumeSessionId?: string;
  /** google-adk only: a scripted state-writing tool (apply_state_step) writes
   *  entry `step - 1` through toolContext.state (5bc5351). */
  adkStateScript?: ReadonlyArray<Readonly<Record<string, JsonValue>>>;
  /** google-adk only: called once after a normal run with ADK's own
   *  session.state read back (never yielded as a native event). */
  onSessionState?: (state: JsonValue) => void;
  /** google-adk only: called once after a normal run, after onSessionState,
   *  with the initial state of two fresh sessions ADK's session service
   *  starts: one for the capture's user and one for another user (never
   *  yielded as a native event). */
  onCrossSessionState?: (states: { sameUser: JsonValue; otherUser: JsonValue }) => void;
  /** google-adk only: genai safety settings for the LlmAgent's
   *  generateContentConfig.safetySettings (scenario.ts adkSafetySettings). */
  adkSafetySettings?: ReadonlyArray<{ readonly category: HarmCategory; readonly threshold: HarmBlockThreshold }>;
  /** google-adk only: runAsync's RunConfig.streamingMode (scenario.ts
   *  adkStreamingMode); the values are ADK's StreamingMode strings. */
  adkStreamingMode?: StreamingMode;
  /** google-adk only: the LlmAgent's outputSchema as field name -> value type
   *  (scenario.ts adkOutputSchema). */
  adkOutputSchema?: Readonly<Record<string, "string" | "number" | "boolean">>;
  /** google-adk only: the runner's contextCacheConfig (scenario.ts adkContextCache). */
  adkContextCache?: { readonly minTokens?: number; readonly ttlSeconds?: number; readonly cacheIntervals?: number };
  /** claude-agent-sdk only: programmatic subagents for the query's
   *  options.agents, with the Agent tool enabled and auto-allowed; a
   *  background:true launch keeps the input open until its task_notification
   *  and the turn it wakes have arrived. See scenario.ts `claudeSubagents`. */
  subagents?: Readonly<
    Record<
      string,
      {
        description: string;
        prompt: string;
        tools?: readonly string[];
        model?: string;
        maxTurns?: number;
        background?: boolean;
      }
    >
  >;
  /** openai-agents only: a second agent the main agent can hand off to (same
   *  model and MCP servers). See scenario.ts `openaiHandoff`. */
  handoff?: { name: string; instructions: string; handoffDescription?: string };
  /** openai-agents only: several handoff targets on the main agent (≥2), so
   *  one response can carry more than one transfer. See scenario.ts
   *  `openaiHandoffs`. */
  handoffs?: ReadonlyArray<{ name: string; instructions: string; handoffDescription?: string }>;
  /** vercel-ai and openai-agents: add OpenAI's hosted web search tool. See
   *  scenario.ts `vercelWebSearch` and `openaiWebSearch`. */
  webSearch?: boolean;
  /** vercel-ai only: the AI SDK provider to run through instead of OpenAI's
   *  Responses API. See scenario.ts `vercelProvider`. */
  aiProvider?: "anthropic" | "google" | "openai-chat";
  /** openai-agents only: the model API behind the agent instead of the Responses
   *  API. See scenario.ts `openaiModelApi`. */
  modelApi?: "chat-completions" | "ai-sdk-anthropic" | "ai-sdk-google";
  /** pi only: hold this tool back until the first turn has finished. See
   *  scenario.ts `piLateTool`. */
  lateTool?: string;
  /** pi only: abort the run at the first streamed text. See scenario.ts `piCancel`. */
  cancelAtText?: boolean;
}

/** The LLM/process boundary contract every capture agent implements. */
export type CaptureRunFn = (input: CaptureRunInput) => AsyncIterable<JsonValue>;
