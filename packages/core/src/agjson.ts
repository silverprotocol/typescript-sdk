import { z } from "zod";
import { boundRecord, isZodPlainObject } from "./bound-record.js";

// ─────────────────────────────────────────────────────────────────────────────
// AgJSON v1 — CORE + EXTENDED + ADVANCED profiles (spec §9). Input arms (§3) are
// added in a later TDD step. Authoritative schema: silverprotocol/SPEC.md.
// ─────────────────────────────────────────────────────────────────────────────

// Opaque JSON value (spec §0.1 "unknown" = any-JSON pass-through; NEVER `any`).
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
// The rules: z.union([z.string(), z.number(), z.boolean(), z.null(),
// z.array(JsonValue), z.record(z.string(), JsonValue)]). That union recursed
// once per nesting level, so a value a thousand-odd levels deep overflowed the
// call stack (sooner in a cold process or under a deep caller). JsonValue
// applies the same rules in one iterative pass that builds the same output;
// a value that fails them gets one issue.

const isJsonLeaf = (x: unknown): boolean =>
  typeof x === "string" || typeof x === "boolean" || x === null || (typeof x === "number" && Number.isFinite(x));

/**
 * The union's output for `v`, or undefined where the union rejects it, in one
 * iterative pass: arrays element by element (a hole is undefined, so it
 * fails), records as z.record reads them (zod's isPlainObject; own enumerable
 * keys in Reflect.ownKeys order, `__proto__` skipped, a symbol key failing).
 * A node reached twice yields one output node, as zod's memo does, so a cycle
 * is copied as a cycle.
 */
function jsonValueOutput(v: unknown): { value: JsonValue } | undefined {
  if (isJsonLeaf(v)) return { value: v as JsonValue };
  if (typeof v !== "object" || v === null) return undefined;
  type Node = JsonValue[] | { [k: string]: JsonValue };
  const outputs = new Map<object, Node>();
  const pending: object[] = [];
  const nodeOf = (x: object): Node | undefined => {
    const seen = outputs.get(x);
    if (seen !== undefined) return seen;
    let node: Node;
    if (Array.isArray(x)) node = [];
    else if (isZodPlainObject(x)) node = {};
    else return undefined;
    outputs.set(x, node);
    pending.push(x);
    return node;
  };
  const valueOf = (x: unknown): JsonValue | undefined => {
    if (isJsonLeaf(x)) return x as JsonValue;
    if (typeof x !== "object" || x === null) return undefined;
    return nodeOf(x);
  };
  const root = nodeOf(v);
  if (root === undefined) return undefined;
  while (pending.length > 0) {
    const x = pending.pop()!;
    const node = outputs.get(x)!;
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length; i++) {
        const out = valueOf(x[i]);
        if (out === undefined) return undefined;
        (node as JsonValue[])[i] = out;
      }
      continue;
    }
    for (const key of Reflect.ownKeys(x)) {
      if (key === "__proto__") continue;
      if (!Object.prototype.propertyIsEnumerable.call(x, key)) continue;
      if (typeof key !== "string") return undefined;
      const out = valueOf((x as Record<string, unknown>)[key]);
      if (out === undefined) return undefined;
      (node as { [k: string]: JsonValue })[key] = out;
    }
  }
  return { value: root };
}

export const JsonValue: z.ZodType<JsonValue> = z.unknown().transform((v, ctx) => {
  const out = jsonValueOutput(v);
  if (out !== undefined) return out.value;
  // One issue, whatever the value's size: a per-member issue list grows with the input.
  ctx.issues.push({ code: "custom", message: "Invalid JSON value", path: [], input: v } as never);
  return z.NEVER;
});

// Host-only namespaced side metadata (spec §0.4 `_meta`).
export const AgMeta = z.record(z.string(), JsonValue).apply(boundRecord);
export type AgMeta = z.infer<typeof AgMeta>;

// Source union (spec §2): MCP base64 + the Anthropic/Gemini url/file superset.
export const AgSource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("base64"), mediaType: z.string(), data: z.string() }),
  z.object({ type: z.literal("url"), url: z.string(), mediaType: z.string().optional() }),
  z.object({ type: z.literal("file"), fileId: z.string(), mediaType: z.string().optional() }),
]);
export type AgSource = z.infer<typeof AgSource>;

// Grounding-source payload union (spec §2/§4): the §4 `source` event's payload
// union, extracted here so it can be reused verbatim by BOTH the event arm and
// AgTurnRecord.sources[] — one definition, DRY, cast-free.
export const AgSourcePayload = z.union([
  AgSource,
  z.object({ url: z.string(), title: z.string().optional() }),
  z.object({
    type: z.literal("document"),
    mediaType: z.string().optional(),
    title: z.string().optional(),
    filename: z.string().optional(),
  }),
]);
export type AgSourcePayload = z.infer<typeof AgSourcePayload>;

// Finish-reason superset (spec §4).
export const AgFinishReason = z.enum([
  "stop",
  "token_limit",
  "context_window_exceeded",
  "tool_call",
  "paused",
  "pause_turn",
  "refusal",
  "safety_blocked",
  "malformed_tool_call",
  "unexpected_tool_call",
  "rejected",
  "other",
  "unknown",
]);
export type AgFinishReason = z.infer<typeof AgFinishReason>;

// Tool-result outcome (spec §2/§4): `denied` is its own outcome; `input_required` = MCP MRTR pause.
export const ToolOutcome = z.enum(["ok", "error", "denied", "input_required"]);
export type ToolOutcome = z.infer<typeof ToolOutcome>;

// ─── EXTENDED shared sub-types (spec §2 / §4) ────────────────────────────────

// Replay-load-bearing provider metadata (OpenAI itemId etc.). Spec §2 brands it
// nominally distinct from AgMeta; the brand is a compile-time-only phantom
// (`__brand`, never serialized — §0.4) so a provider-replay bag is never confused
// with host-only `_meta`. The provider-replay channel imposes NO key namespacing.
// Runtime validation == AgMeta; `.brand()` adds the zod-native nominal marker
// (the brand is type-level only, never on the wire).
export const AgProviderMeta = AgMeta.brand<"AgProviderMeta">();
export type AgProviderMeta = z.infer<typeof AgProviderMeta>;

// Opaque provider-bound reasoning blob (spec §2): signatures / encrypted /
// redacted reasoning, echoed back byte-identical or multi-turn reasoning breaks.
export const AgOpaqueKind = z.enum(["signature", "ciphertext", "encrypted", "redacted"]);
export type AgOpaqueKind = z.infer<typeof AgOpaqueKind>;
export const AgOpaque = z.object({
  kind: AgOpaqueKind,
  value: z.string(),
  provider: z.string().optional(),
});
export type AgOpaque = z.infer<typeof AgOpaque>;

// MCP content-block annotations (MCP-frozen verbatim — spec §0.4 / §2). Carried
// through reduce() UNCHANGED.
export const AgAnnotations = z.object({
  audience: z.array(z.enum(["user", "assistant"])).optional(),
  priority: z.number().optional(),
  lastModified: z.string().optional(),
});
export type AgAnnotations = z.infer<typeof AgAnnotations>;

// MCP embedded resource (spec §2). UI surfaces ride here (uri="ui://…").
export const AgEmbeddedResource = z.object({
  uri: z.string(),
  mimeType: z.string().optional(),
  text: z.string().optional(),
  blob: z.string().optional(),
  _meta: AgMeta.optional(),
});
export type AgEmbeddedResource = z.infer<typeof AgEmbeddedResource>;

// Citation (spec §2): typed location union; index FRAME + UNIT explicit
// (Gemini grounding = UTF-8 BYTE offsets). Shared head + a kind-discriminated tail.
const AgCitationUnit = z.enum(["char", "byte", "utf16"]);
const AgCitationBounds = z.enum(["[start,end)", "[start,end]"]);
const citationHead = {
  citedText: z.string(),
  source: z.string().optional(),
  title: z.string().optional(),
  confidence: z.union([z.number(), z.array(z.number())]).optional(),
  confidenceScores: z.array(z.number()).optional(),
  encryptedIndex: z.string().optional(),
  indexFrame: z.enum(["source", "response"]).optional(),
};
export const AgCitation = z.discriminatedUnion("kind", [
  z.object({
    ...citationHead,
    kind: z.literal("char"),
    documentIndex: z.number(),
    startCharIndex: z.number(),
    endCharIndex: z.number(),
    unit: AgCitationUnit.optional(),
    bounds: AgCitationBounds.optional(),
  }),
  z.object({
    ...citationHead,
    kind: z.literal("page"),
    documentIndex: z.number(),
    startPage: z.number(),
    endPage: z.number(),
  }),
  z.object({
    ...citationHead,
    kind: z.literal("block"),
    documentIndex: z.number(),
    startBlockIndex: z.number(),
    endBlockIndex: z.number(),
  }),
  z.object({
    ...citationHead,
    kind: z.literal("url"),
    url: z.string(),
    startIndex: z.number().optional(),
    endIndex: z.number().optional(),
    unit: AgCitationUnit.optional(),
    bounds: AgCitationBounds.optional(),
  }),
  z.object({
    ...citationHead,
    kind: z.literal("offset"),
    startIndex: z.number(),
    endIndex: z.number(),
    sourceIds: z.array(z.string()),
    partIndex: z.number().optional(),
    unit: AgCitationUnit,
    bounds: AgCitationBounds,
  }),
]);
export type AgCitation = z.infer<typeof AgCitation>;

// Usage (spec §4). `cumulative:true` ⇒ must de-cumulate (Anthropic).
// Hand-written interface (required for self-recursive `byModel`; mirrors JsonValue / AgBlock pattern).
export interface AgUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  toolUseInputTokens?: number;
  totalTokens?: number;
  totalTokensRaw?: number;            // the provider's own reported total, verbatim; present only where totalTokens differs from it (§4 inclusion note)
  costUsd?: number;
  costScope?: string;                 // the accounting scope of costUsd where it is a running total over a scope other than this object's own (e.g. "query"); absent = costUsd has the scope this object's cumulative flag declares (§4 costUsd note)
  cumulative?: boolean;
  byModel?: Record<string, AgUsage>;  // per-model breakdown (self-recursive; A2-additive)
  serverToolRequests?: number;        // server-executed MCP tool-request count (A2-additive)
}
export const AgUsage: z.ZodType<AgUsage> = z.lazy(() =>
  z.object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
    reasoningTokens: z.number().optional(),
    toolUseInputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
    totalTokensRaw: z.number().optional(),
    costUsd: z.number().optional(),
    costScope: z.string().optional(),
    cumulative: z.boolean().optional(),
    byModel: z.record(z.string(), AgUsage).apply(boundRecord).optional(),
    serverToolRequests: z.number().optional(),
  }),
);

// Safety signal (spec §4).
export const AgSafety = z.object({
  category: z.string(),
  score: z.number().optional(),
  probability: z.string().optional(),
  blocked: z.boolean().optional(),
});
export type AgSafety = z.infer<typeof AgSafety>;

// HITL choice / auth-config (spec §4 / §7). `AgChoice.value` is opaque.
export const AgChoice = z.object({
  id: z.string(),
  label: z.string(),
  value: JsonValue.optional(),
});
export type AgChoice = z.infer<typeof AgChoice>;

// A declared accept variant on a HITL ask (spec §7 grant modes, draft.2). `id` is
// ASKER-OPAQUE — the protocol carries the mode set, never mode semantics. NOT an
// AgChoice: choices ARE the question (kind:"choice"); grant modes QUALIFY the yes
// on any kind, with decline remaining the universal structural affordance.
export const AgGrantMode = z.object({
  id: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
});
export type AgGrantMode = z.infer<typeof AgGrantMode>;

export const AgAuthConfig = z.object({
  scheme: z.string(),
  scopes: z.array(z.string()).optional(),
  authorizationUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  clientId: z.string().optional(),
  audience: z.string().optional(),
});
export type AgAuthConfig = z.infer<typeof AgAuthConfig>;

// HITL ask kind enum (spec §4 / §7) — shared by hitl.ask and AgPausedAsk.
export const AgAskKind = z.enum(["approval", "form", "text", "choice", "auth", "url"]);
export type AgAskKind = z.infer<typeof AgAskKind>;

// A single paused ask entry (spec §4): shared between hitl.ask and
// AgOutcome.paused.asks[]. `schema` / `metadata.value` are opaque pass-through
// (LangGraph interrupt(value: Any) rides metadata, §7).
export const AgPausedAsk = z.object({
  askId: z.string(),
  kind: AgAskKind,
  message: z.string().optional(),
  toolCallId: z.string().optional(),
  schema: JsonValue.optional(),
  choices: z.array(AgChoice).optional(),
  grantModes: z.array(AgGrantMode).optional(), // declared accept variants (spec §7, draft.2); absent/empty ⇒ plain accept/decline
  authConfig: AgAuthConfig.optional(),
  url: z.string().optional(),
  reason: z.string().optional(),
  metadata: AgMeta.optional(),
  requestState: z.string().optional(),
  inputKey: z.string().optional(),
  duringRun: z.boolean().optional(), // the host takes the answer while the run goes on (spec §7)
  token: z.string().optional(),
  expiresAt: z.string().optional(),
});
export type AgPausedAsk = z.infer<typeof AgPausedAsk>;

// HITL answer resume payload (spec §7), carried in AgInput.kind:"resume"
// answers[]. There is NO `hitl.answer` wire type — the answer flows INPUT-side.
// `grantModeId` (draft.2) is the grant-mode echo; the intra-object half of its
// contract (never on a non-resolved answer) is enforced at parse below, the
// cross-object half (required-iff-declared, echo ∈ declared) needs the
// originating AgPausedAsk and lives in `validateHitlAnswer`.
export const AgHitlAnswer = z
  .object({
    askId: z.string(),
    status: z.enum(["resolved", "declined", "cancelled"]),
    reply: JsonValue.optional(),
    grantModeId: z.string().optional(),
    reason: z.string().optional(),
    token: z.string().optional(),
    requestState: z.string().optional(),
  })
  .refine((a) => a.grantModeId === undefined || a.status === "resolved", {
    abort: true,
    message: "grantModeId is only valid on a resolved answer (declining is not a mode — spec §7)",
  });
export type AgHitlAnswer = z.infer<typeof AgHitlAnswer>;

// The cross-object half of the grant-mode contract (spec §7, draft.2) — the
// reference validator a host runs BEFORE dispatching an answer, against the
// fold's own persisted AgPausedAsk record (turn.asks[]; hitl.ask is live-only).
// Also enforces the pre-existing §7 MUST that `requestState` echo byte-identical.
export type AgHitlAnswerValidation =
  | { ok: true }
  | {
      ok: false;
      code:
        | "ask-id-mismatch"
        | "grant-mode-missing"
        | "grant-mode-undeclared"
        | "grant-mode-without-declaration"
        | "grant-mode-on-nonresolved"
        | "request-state-mismatch"
        | "unknown-status";
      message: string;
    };

export function validateHitlAnswer(ask: AgPausedAsk, answer: AgHitlAnswer): AgHitlAnswerValidation {
  // draft.4 §0.2 (workspace#20 decision 6): an undefined status is rejected
  // before dispatch, never read as a grant. The typed path already fails at
  // parse; this closes the fail-open for a raw or hand-built answer.
  const statuses: readonly unknown[] = AgHitlAnswer.shape.status.options;
  if (!statuses.includes(answer.status)) {
    return { ok: false, code: "unknown-status", message: `status ${JSON.stringify(answer.status) ?? "undefined"} is not a defined AgHitlAnswer status (spec §0.2, §7)` };
  }
  if (answer.askId !== ask.askId) {
    return { ok: false, code: "ask-id-mismatch", message: `answer.askId ${JSON.stringify(answer.askId)} does not name ask ${JSON.stringify(ask.askId)}` };
  }
  if (ask.requestState !== undefined && answer.requestState !== ask.requestState) {
    return { ok: false, code: "request-state-mismatch", message: "requestState MUST echo the originating ask byte-identical (spec §7)" };
  }
  const declared = ask.grantModes !== undefined && ask.grantModes.length > 0 ? ask.grantModes : undefined;
  if (answer.grantModeId !== undefined) {
    // Parse already rejects this arm; kept for unparsed/hand-built objects.
    if (answer.status !== "resolved") {
      return { ok: false, code: "grant-mode-on-nonresolved", message: "grantModeId is only valid on a resolved answer (spec §7)" };
    }
    if (declared === undefined) {
      return { ok: false, code: "grant-mode-without-declaration", message: "the originating ask declared no grantModes (spec §7)" };
    }
    if (!declared.some((m) => m.id === answer.grantModeId)) {
      return { ok: false, code: "grant-mode-undeclared", message: `grantModeId ${JSON.stringify(answer.grantModeId)} is not a declared mode id (spec §7)` };
    }
  } else if (answer.status === "resolved" && declared !== undefined) {
    return { ok: false, code: "grant-mode-missing", message: "a resolved answer to a grantModes-declaring ask MUST echo a grantModeId (spec §7)" };
  }
  return { ok: true };
}

// MCP MRTR pending-input carrier (spec §2 / §7): rides `tool-result.pendingInput`
// (and `tool.done.pendingInput`) when `outcome==="input_required"`. `inputKeys`
// (plural) = the set of STILL-PENDING request keys (distinct from the singular
// `inputKey` an ask resolves — spec §7).
export const AgPendingInput = z.object({
  requestState: z.string().optional(),
  inputKeys: z.array(z.string()).optional(),
});
export type AgPendingInput = z.infer<typeof AgPendingInput>;

// AgBlock — the full object-form union (spec §2). The SAME union appears in
// both directions (input messages, output content, tool-result.content), so the
// `tool-result.content` arm is recursively `AgBlock[]` and the schema is `z.lazy`.
// CORE = text | image | tool-call | tool-result; EXTENDED adds reasoning,
// compaction, search-result, code, code-result, document, file, audio, data,
// provider-raw, resource, resource-link, plus citations on `text` (spec §9 —
// all 16 AgBlock kinds are CORE/EXTENDED; ADVANCED adds no additional kinds).
// Every EXTENDED arm carries the optional `annotations` / `_meta` side channels
// (and `providerMetadata` where the spec puts it).
type BlockMeta = {
  providerMetadata?: AgProviderMeta;
  annotations?: AgAnnotations;
  _meta?: AgMeta;
};
export type AgBlock =
  | ({ type: "text"; text: string; citations?: AgCitation[]; phase?: string } & BlockMeta)
  | ({ type: "image"; source: AgSource } & BlockMeta)
  | ({ type: "audio"; source: AgSource } & BlockMeta)
  | ({ type: "file"; source: AgSource; filename?: string } & BlockMeta)
  | ({ type: "document"; source: AgSource; title?: string } & BlockMeta)
  | { type: "resource"; resource: AgEmbeddedResource; annotations?: AgAnnotations; _meta?: AgMeta }
  | {
      type: "resource-link";
      uri: string;
      name?: string;
      title?: string;
      description?: string;
      mimeType?: string;
      size?: number;
      providerMetadata?: AgProviderMeta;
      annotations?: AgAnnotations;
      _meta?: AgMeta;
    }
  | { type: "code"; language: string; code: string; providerMetadata?: AgProviderMeta; annotations?: AgAnnotations; _meta?: AgMeta }
  | {
      type: "code-result";
      outcome: "ok" | "failed" | "deadline_exceeded";
      output: string;
      providerMetadata?: AgProviderMeta;
      annotations?: AgAnnotations;
      _meta?: AgMeta;
    }
  // ONE reasoning block (visible text + optional opaque provider-bound part).
  // opaque/providerMetadata/itemId are REPLAY-LOAD-BEARING (round-trip byte-identical).
  | ({
      type: "reasoning";
      text?: string;
      phase?: string; // draft.4 open-string label (§2), folded from reasoning.start/end
      opaque?: AgOpaque;
      provider?: string;
      providerDetails?: JsonValue;
      itemId?: string;
    } & BlockMeta)
  // A provider-bound conversation summary (Pydantic CompactionPart); mirrors reasoning.
  | { type: "compaction"; text?: string; opaque?: AgOpaque; provider?: string; annotations?: AgAnnotations; _meta?: AgMeta }
  // A grounding/search result carrying an opaque per-result replay blob.
  | {
      type: "search-result";
      url?: string;
      title?: string;
      opaque?: AgOpaque;
      pageAge?: string;
      annotations?: AgAnnotations;
      _meta?: AgMeta;
    }
  | ({
      type: "tool-call";
      toolCallId: string;
      name: string;
      input: JsonValue;
      serverName?: string;
      providerExecuted?: boolean;
      signature?: string; // Gemini thoughtSignature on the tool-call — echo or 400 (replay-load-bearing)
      provider?: string;
      title?: string; // provider/model-supplied tool title (Vercel)
      toolMetadata?: AgMeta; // per-tool metadata bag (Vercel)
      itemId?: string; // OpenAI Responses fc_ item id; DISTINCT from toolCallId (replay-load-bearing)
      approvalCallId?: string; // the toolCallId of the call that carried the approval request whose approval released this one; it can name a call the fold does not hold
      providerCallIndex?: number; // Gemini null-id parallel-call positional index (replay-load-bearing, §8)
      uiVisibility?: ("model" | "app")[]; // MCP Apps access-control scope (from tool's _meta.ui.visibility)
    } & BlockMeta)
  | {
      type: "tool-result";
      toolCallId: string;
      content: AgBlock[];
      outcome?: ToolOutcome;
      // ── ADVANCED tool-result channels (spec §2 / §2.1 / §9) — additive over CORE ──
      structuredContent?: JsonValue; // MODEL-facing structured result (base MCP outputSchema; §2.1)
      uiData?: JsonValue; // surface/view, MODEL-HIDDEN (MCP Apps structuredContent / OpenAI Apps component data; §2.1)
      sideData?: JsonValue; // app-only side data (LangChain ToolMessage.artifact; §2.1)
      errorText?: string; // free-form error message (Vercel tool-output-error); set only when outcome==="error", may be absent on an error (§2.2)
      errorCode?: string; // structured server-tool error code (Anthropic web_search_tool_result_error.error_code)
      toolMetadata?: AgMeta; // per-tool metadata bag (Vercel)
      dynamic?: boolean; // Vercel dynamic-vs-static tool distinction
      pendingInput?: AgPendingInput; // MCP MRTR carrier when outcome==="input_required"
      executedInput?: JsonValue; // the arguments that the call ran with, where the framework's result states them
      preliminary?: boolean; // set when the result is partial/kept-open (tool.done.more:true); cleared by the final tool.done
      isError?: boolean; // MCP-frozen field, kept verbatim (derived: outcome==="error")
      providerMetadata?: AgProviderMeta;
      annotations?: AgAnnotations;
      _meta?: AgMeta;
    }
  | { type: "data"; name: string; id?: string; data: JsonValue; transient?: boolean; annotations?: AgAnnotations; _meta?: AgMeta }
  // LAST-resort carry of a native value without a typed target. `partial: true`: `raw` is the normalizer's notice for a
  // part of a kind it does not know, and not that part; an absent `partial` never says that `raw` is the original.
  | ({ type: "provider-raw"; vendor: string; raw: JsonValue; partial?: boolean } & BlockMeta);

// Per-block optional side-channel fields, spread into each arm (spec §2).
const blockMeta = {
  providerMetadata: AgProviderMeta.optional(),
  annotations: AgAnnotations.optional(),
  _meta: AgMeta.optional(),
};
// `resource` / `resource-link` / non-provider-bound blocks carry annotations + _meta
// only (no providerMetadata per spec §2).
const blockAnno = {
  annotations: AgAnnotations.optional(),
  _meta: AgMeta.optional(),
};

/**
 * The resource-link block (draft.5): MCP's ResourceLink members,
 * each optional beside the required `uri`. `size` is an integer, as ruled.
 * It is exported so a normalizer can check each native member against
 * core's own schema, and route a member that fails to the residual
 * provider-raw (§8.0 item 31). Check with `shape.<member>.validate(v)` first
 * and parse only a member that passes: `validate` stops at the first failing
 * element, while `safeParse` lists every one.
 */
export const AgResourceLinkBlock = z.object({
  ...blockMeta,
  type: z.literal("resource-link"),
  uri: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().int({ abort: true }).optional(),
});

export const AgBlock: z.ZodType<AgBlock> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({
      ...blockMeta,
      type: z.literal("text"),
      text: z.string(),
      citations: z.array(AgCitation).optional(),
      phase: z.string().optional(), // draft.4: OPEN string, never z.enum (a closed value would drop the event)
    }),
    z.object({ ...blockMeta, type: z.literal("image"), source: AgSource }),
    z.object({ ...blockMeta, type: z.literal("audio"), source: AgSource }),
    z.object({ ...blockMeta, type: z.literal("file"), source: AgSource, filename: z.string().optional() }),
    z.object({ ...blockMeta, type: z.literal("document"), source: AgSource, title: z.string().optional() }),
    z.object({ ...blockAnno, type: z.literal("resource"), resource: AgEmbeddedResource }),
    AgResourceLinkBlock,
    z.object({ ...blockMeta, type: z.literal("code"), language: z.string(), code: z.string() }),
    z.object({
      ...blockMeta,
      type: z.literal("code-result"),
      outcome: z.enum(["ok", "failed", "deadline_exceeded"]),
      output: z.string(),
    }),
    z.object({
      ...blockMeta,
      type: z.literal("reasoning"),
      text: z.string().optional(),
      phase: z.string().optional(), // draft.4: OPEN string, never z.enum
      opaque: AgOpaque.optional(),
      provider: z.string().optional(),
      providerDetails: JsonValue.optional(),
      itemId: z.string().optional(),
    }),
    z.object({
      ...blockAnno,
      type: z.literal("compaction"),
      text: z.string().optional(),
      opaque: AgOpaque.optional(),
      provider: z.string().optional(),
    }),
    z.object({
      ...blockAnno,
      type: z.literal("search-result"),
      url: z.string().optional(),
      title: z.string().optional(),
      opaque: AgOpaque.optional(),
      pageAge: z.string().optional(),
    }),
    z.object({
      ...blockMeta,
      type: z.literal("tool-call"),
      toolCallId: z.string(),
      name: z.string(),
      input: JsonValue,
      serverName: z.string().optional(),
      providerExecuted: z.boolean().optional(),
      signature: z.string().optional(),
      provider: z.string().optional(),
      title: z.string().optional(),
      toolMetadata: AgMeta.optional(),
      itemId: z.string().optional(),
      approvalCallId: z.string().optional(),
      providerCallIndex: z.number().optional(),
      uiVisibility: z.array(z.enum(["model", "app"])).optional(),
    }),
    z.object({
      type: z.literal("tool-result"),
      toolCallId: z.string(),
      content: z.array(AgBlock),
      outcome: ToolOutcome.optional(),
      // ── ADVANCED tool-result channels (spec §2 / §2.1 / §9) — additive over CORE ──
      structuredContent: JsonValue.optional(),
      uiData: JsonValue.optional(),
      sideData: JsonValue.optional(),
      errorText: z.string().optional(),
      errorCode: z.string().optional(),
      toolMetadata: AgMeta.optional(),
      dynamic: z.boolean().optional(),
      pendingInput: AgPendingInput.optional(),
      executedInput: JsonValue.optional(),
      preliminary: z.boolean().optional(),
      isError: z.boolean().optional(),
      providerMetadata: AgProviderMeta.optional(),
      annotations: AgAnnotations.optional(),
      _meta: AgMeta.optional(),
    }),
    z.object({
      ...blockAnno,
      type: z.literal("data"),
      name: z.string(),
      id: z.string().optional(),
      data: JsonValue,
      transient: z.boolean().optional(),
    }),
    z.object({ ...blockMeta, type: z.literal("provider-raw"), vendor: z.string(), raw: JsonValue, partial: z.boolean().optional() }),
  ]),
);

// Outcome (spec §4). The within-run pause `{type:"paused", asks}` is the EXTENDED
// (HITL) arm: the turn parks on one or more asks; `result` MAY accompany a pause
// (a partial value emitted before parking). `{type:"aborted"}` is turn.abort's
// dedicated marker (symmetric with the error arm) — taskState is verbatim-A2A
// only and is NEVER reducer-invented.
/** A call of the turn that has no result and that the framework left to its caller. A member that a later revision adds is
 *  no fault here, as in the other shapes. */
export const AgOpenCall = z.object({ toolCallId: z.string() });
export type AgOpenCall = z.infer<typeof AgOpenCall>;
export const AgOutcome = z.discriminatedUnion("type", [
  z.object({ type: z.literal("success"), result: JsonValue.optional() }),
  // retriable (draft.5): the producer's judgement, recorded from turn.error; absent = unstated, not false.
  z.object({ type: z.literal("error"), message: z.string(), code: z.string().optional(), retriable: z.boolean().optional() }),
  z.object({ type: z.literal("rejected"), reason: z.string().optional() }),
  z.object({ type: z.literal("aborted"), reason: z.string().optional() }),
  z.object({ type: z.literal("paused"), asks: z.array(AgPausedAsk), openCalls: z.array(AgOpenCall).optional(), result: JsonValue.optional() }),
]);
export type AgOutcome = z.infer<typeof AgOutcome>;

// "notice" (spec §3, draft.2): a PERSISTED, NON-CONVERSATIONAL transcript row — a
// host/adapter/framework-injected annotation. NEVER replayed to the model, never
// merged into assistant content, never `role:"system"` (that names instructions).
export const AgRole = z.enum(["user", "assistant", "tool", "system", "notice"]);
export type AgRole = z.infer<typeof AgRole>;

// The architecture layer that injected a notice row (spec §3, draft.2; meaningful
// only with role:"notice"): host = the application; adapter = the normalizer/
// bridge layer synthesized it; framework = the normalized stream emitted it.
export const AgNoticeSource = z.enum(["host", "adapter", "framework"]);
export type AgNoticeSource = z.infer<typeof AgNoticeSource>;

// Sentinel for removing all messages in a turn (spec §4 message.remove / §5).
export const REMOVE_ALL = "*" as const;

// ─── ADVANCED helper types (spec §2 / §3 / §4 / §9) ──────────────────────────

// The unified message object (spec §3.2): one type, both directions. Input-only
// fields are optional. Carried by `messages.snapshot` and reconstructed into
// `AgReduceResult.messages` (§5). `messageMetadata` is an opaque app bag
// (Vercel usage accounting + the A2UI `a2uiClientDataModel` snapshot key, §11.1).
export const AgMessage = z.object({
  id: z.string(),
  role: AgRole,
  content: z.array(AgBlock),
  turnId: z.string().optional(),
  threadId: z.string().optional(),
  candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
  referenceTurnIds: z.array(z.string()).optional(),
  messageMetadata: JsonValue.optional(),
  extensions: z.array(z.string()).optional(),
  metadata: AgMeta.optional(),
  agentId: z.string().optional(),   // agent that produced this message (A2-additive)
  agentName: z.string().optional(), // human-readable agent name (A2-additive)
  agentRole: z.string().optional(), // role of the agent in the pipeline (A2-additive)
  noticeSource: AgNoticeSource.optional(), // role:"notice" only — injecting layer (spec §3, draft.2)
  model: z.string().optional(),     // model that produced this message (A2-additive)
  usage: AgUsage.optional(),        // per-message token usage (landed from message.end.usage; A2-additive)
});
export type AgMessage = z.infer<typeof AgMessage>;

// The A2A streamed-artifact ENTITY (spec §2 — the ONLY meaning of "artifact").
// Side-channel, NOT an AgBlock; reduce() lands these in
// `AgReduceResult.artifacts` (§5). `extensions` = foreign A2A active-extension URIs.
export const AgArtifact = z.object({
  artifactId: z.string(),
  turnId: z.string(),
  threadId: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  parts: z.array(AgBlock),
  extensions: z.array(z.string()).optional(),
  _meta: AgMeta.optional(),
});
export type AgArtifact = z.infer<typeof AgArtifact>;

// Turn trigger descriptor (A2-additive; folded from turn.start.trigger onto AgTurnRecord.trigger).
export const AgTrigger = z.object({
  kind: z.enum(["user", "resume", "schedule", "webhook", "email", "agent", "cron", "unknown"]),
  ref: z.string().optional(),
});
export type AgTrigger = z.infer<typeof AgTrigger>;

// A folded handoff edge (spec §2 `AgTurnRecord.handoffs[]` / §4 handoff event).
export const AgHandoffRecord = z.object({
  kind: z.enum(["transfer", "escalate"]).optional(),
  fromAgentId: z.string().optional(),
  toAgentId: z.string().optional(),
  toAgentName: z.string().optional(),
});
export type AgHandoffRecord = z.infer<typeof AgHandoffRecord>;

// A ToS-must-render record (spec §2 `AgTurnRecord.displayRequired[]` / §4
// display.required event).
export const AgDisplayRequired = z.object({
  provider: z.string(),
  html: z.string(),
});
export type AgDisplayRequired = z.infer<typeof AgDisplayRequired>;

// Agent→client capabilities (spec §3 / §6 / §11.5) — the in-band other half of
// negotiation, an A2A AgentCard-compatible superset advertised on the first turn
// (carrier: the `agent.capabilities` event, §4). Defined here (before AgTurnRecord)
// so AgTurnRecord can reference it without z.lazy().
export const AgCapabilities = z.object({
  streaming: z.object({ partialMessages: z.boolean().optional() }).optional(),
  pushNotifications: z.boolean().optional(),
  securitySchemes: z.array(AgAuthConfig).optional(),
  extensions: z.array(z.string()).optional(), // foreign A2A active-extension URIs
  uiCatalogs: z.array(z.string()).optional(),
  profile: z.enum(["CORE", "EXTENDED", "ADVANCED"]).optional(),
  // draft.6: the non-thread memory scopes the host persists (§8.0 host obligation 7);
  // absent declares none. Folded onto the turn by the agent.capabilities row.
  memoryScopes: z.array(z.enum(["agent", "user", "skill"])).optional(),
});
export type AgCapabilities = z.infer<typeof AgCapabilities>;

// Per-turn folded record (spec §2): paused asks, prompt.blocked safety, handoffs,
// sources, lifecycle state. Part of AgReduceResult; restorable on snapshot resync (§5).
export const AgTurnRecord = z.object({
  turnId: z.string(),
  parentTurnId: z.string().optional(),
  // A nested turn only, from its subagent.start: the tool call that started it, and its agent.
  toolCallId: z.string().optional(),
  agentId: z.string().optional(),
  agentName: z.string().optional(),
  threadId: z.string(),
  outcome: AgOutcome.optional(),
  finishReason: AgFinishReason.optional(),
  finishReasonRaw: z.string().optional(), // the native finish value verbatim, folded from turn.done (§2, draft.4)
  usage: AgUsage.optional(),
  safety: z.array(AgSafety).optional(),
  handoffs: z.array(AgHandoffRecord).optional(),
  sourceIds: z.array(z.string()).optional(),
  sources: z.array(z.object({
    sourceId: z.string(),
    source: AgSourcePayload, // the §4 source arm's payload union, landed verbatim
    chunkIndex: z.number().optional(),
    providerMetadata: AgProviderMeta.optional(),
  })).optional(), // grounding sources folded from source events; sourceIds stays as the derived index
  promptBlocked: z.object({
    reason: z.enum(["safety", "blocklist", "prohibited", "other"]), // mirrors the §4 prompt.blocked reason enum exactly
    reasonRaw: z.string().optional(), // folded from prompt.blocked.reasonRaw verbatim (draft.8)
    safety: z.array(AgSafety).optional(),
  }).optional(),
  asks: z.array(AgPausedAsk).optional(),
  taskState: z.string().optional(), // verbatim A2A TaskState (never reducer-invented); no outcome-target mapping
  displayRequired: z.array(AgDisplayRequired).optional(),
  trigger: AgTrigger.optional(), // what triggered this turn (A2-additive)
  guardrails: z.array(z.object({
    target: z.enum(["input", "output", "tool"]),
    passed: z.boolean(),
    action: z.enum(["block", "retry", "rewrite", "override", "terminate"]).optional(),
    reason: z.string().optional(),
    guardrailName: z.string().optional(),
    safety: z.array(AgSafety).optional(),
  })).optional(), // guardrail evaluations folded from guardrail.result events (A2-additive)
  capabilities: AgCapabilities.optional(), // agent's AgCapabilities folded from agent.capabilities (first-turn negotiation; spec §5)
  inputIds: z.array(z.string()).optional(), // the inputs this turn was opened for, folded from turn.start.inputIds
});
export type AgTurnRecord = z.infer<typeof AgTurnRecord>;

// A folded memory write (spec §5) — the landing record for memory.write events,
// parallel to AgArtifact. Side-channel; NOT an AgBlock. scope="thread" records are
// bound to threadId and REPLACED by a messages.snapshot; scope="agent"/"user"/"skill"
// are a SEPARATE cross-thread persistence axis (durable, NOT bound by the §1.1 thread
// containment tree) and are untouched by a per-thread snapshot.
export const AgMemoryRecord = z.object({
  scope: z.enum(["agent", "user", "skill", "thread"]),
  key: z.string().optional(),
  value: JsonValue,            // required on the LANDED record (the fold seeds it)
  reason: z.string().optional(),
  durable: z.boolean().optional(),
  turnId: z.string().optional(),
  threadId: z.string().optional(),
  _meta: AgMeta.optional(),   // the setting write's _meta (§5): a value write replaces it, a patch only when it carries one
});
export type AgMemoryRecord = z.infer<typeof AgMemoryRecord>;

// How an input stands (spec §4): a host's report on one input. An omitted list is not reported, never empty.
// `running` and `asks` name work and asks, and carry no state.
export const AgRunningWork = z.object({ id: z.string(), toolCallId: z.string().optional() });
export type AgRunningWork = z.infer<typeof AgRunningWork>;
export const AgOpenAsk = z.object({ askId: z.string() });
export type AgOpenAsk = z.infer<typeof AgOpenAsk>;
export const AgInputStanding = z.object({
  inputId: z.string(),
  reportNumber: z.number().int({ abort: true }).nonnegative({ abort: true }), // orders the reports on this input; it is no seq
  turnIds: z.array(z.string()).optional(),
  running: z.array(AgRunningWork).optional(),
  asks: z.array(AgOpenAsk).optional(),
  read: z.boolean().optional(), // an `interject` only: whether the run took its messages, as far as the framework says (spec §3.7)
});
export type AgInputStanding = z.infer<typeof AgInputStanding>;
/** The landing record of `input.update`, keyed by `inputId`. */
export const AgInputRecord = z.object({ ...AgInputStanding.shape, threadId: z.string() });
export type AgInputRecord = z.infer<typeof AgInputRecord>;

/** The landing record of `tool.late.result`, keyed by (`toolCallId`, `resultMessageId`): how work that a call started
 *  ended, after the call's own result. */
export const AgLateResult = z.object({
  threadId: z.string(),
  toolCallId: z.string(),
  resultMessageId: z.string().optional(),
  status: z.enum(["completed", "failed", "stopped", "unknown"]),
  statusRaw: z.string().optional(),
  content: z.array(AgBlock).optional(),
});
export type AgLateResult = z.infer<typeof AgLateResult>;

// reduce() landing container (spec §2 / §5) — the well-typed return of the fold.
export const AgReduceResult = z.object({
  messages: z.array(AgMessage),
  artifacts: z.array(AgArtifact),
  memory: z.array(AgMemoryRecord), // memory side-channel (parallel to artifacts; required)
  turns: z.array(AgTurnRecord),
  state: JsonValue.optional(), // shared-state working copy (opaque, §11.1)
  inputs: z.array(AgInputRecord).optional(), // input.update side-channel; omitted while the fold holds none
  lateResults: z.array(AgLateResult).optional(), // tool.late.result side-channel; omitted while the fold holds none
});
export type AgReduceResult = z.infer<typeof AgReduceResult>;

// A client-advertised frontend tool (spec §3 `AgClientCapabilities.frontendTools[]`).
// `inputSchema` is an opaque JSON Schema (pass-through per §0.1).
export const AgFrontendTool = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: JsonValue,
});
export type AgFrontendTool = z.infer<typeof AgFrontendTool>;

// Client→agent capabilities (spec §3) — the inbound half of the in-band negotiation.
export const AgClientCapabilities = z.object({
  frontendTools: z.array(AgFrontendTool).optional(),
  hitl: z
    .object({
      ask: z.boolean().optional(),
      approveWithEdits: z.boolean().optional(),
      form: z.boolean().optional(),
      auth: z.boolean().optional(),
      grantModes: z.boolean().optional(), // draft.2: client renders declared accept variants + echoes grantModeId (spec §7)
    })
    .optional(),
  streaming: z.object({ partialMessages: z.boolean().optional() }).optional(),
  uiResources: z
    .object({
      catalogs: z.array(z.string()).optional(),
      htmlResources: z.boolean().optional(),
      viewMessageTurns: z.boolean().optional(), // draft.4: view ui/message + sendFollowUpMessage delivered as a later kind:"start" turn (spec §6)
    })
    .optional(),
  state: z.object({ jsonPatch: z.boolean().optional() }).optional(),
});
export type AgClientCapabilities = z.infer<typeof AgClientCapabilities>;

// ─── INPUT (spec §3) ─────────────────────────────────────────────────────────

// Reasoning request knob (spec §3): neutral mapping over OpenAI o-series `effort`
// + Anthropic/Gemini thinking `budgetTokens`.
export const AgReasoningConfig = z.object({
  mode: z.enum(["enabled", "disabled"]),
  effort: z.string().optional(), // an open string (§3, §12 draft.8): "minimal" | "low" | "medium" | "high" are documented; any other value passes
  budgetTokens: z.number().optional(),
});
export type AgReasoningConfig = z.infer<typeof AgReasoningConfig>;

// A tool definition carried by `start.run.tools[]` (spec §3). `inputSchema` is an
// opaque JSON Schema (§0.1). `uiVisibility` = MCP Apps access-control scope
// (from the tool's `_meta.ui.visibility`): "model" = model-callable, "app" = app-only.
export const AgToolDef = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: JsonValue,
  strict: z.boolean().optional(),
  providerExecuted: z.boolean().optional(),
  uiVisibility: z.array(z.enum(["model", "app"])).optional(),
  source: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("mcp"), serverName: z.string() }),
      z.object({ type: z.literal("function") }),
      z.object({ type: z.literal("frontend") }),
    ])
    .optional(),
  _meta: AgMeta.optional(),
});
export type AgToolDef = z.infer<typeof AgToolDef>;

// Run configuration carried by the `start` kind (spec §3). `system`/`context`
// revert faithfully to text or AgBlock[]; `responseFormat.schema` is opaque (§0.1).
export const AgRunConfig = z.object({
  model: z.string().optional(),
  system: z.union([z.string(), z.array(AgBlock)]).optional(),
  tools: z.array(AgToolDef).optional(),
  toolChoice: z
    .union([
      z.enum(["auto", "none", "required"]),
      z.object({ type: z.literal("tool"), name: z.string() }),
    ])
    .optional(),
  responseFormat: z
    .object({
      type: z.literal("json_schema"),
      name: z.string().optional(),
      schema: JsonValue,
      strict: z.boolean().optional(),
    })
    .optional(),
  reasoning: AgReasoningConfig.optional(),
  maxTokens: z.number().optional(),
  temperature: z.number().optional(),
  topP: z.number().optional(),
  stopSequences: z.array(z.string()).optional(),
  context: z.array(AgBlock).optional(),
  pushNotification: z
    .object({
      url: z.string(),
      token: z.string().optional(),
      auth: z.object({ scheme: z.string(), credentials: z.string().optional() }).optional(),
    })
    .optional(),
});
export type AgRunConfig = z.infer<typeof AgRunConfig>;

// The spec version this SDK implements (SPEC.md status line + §12). Consumers
// reject a MAJOR mismatch and accept any same-major version (§12 negotiation).
export const AGJSON_VERSION = "1.0.0-rc.11";

const agjsonWireVersion = z
  .string()
  .refine((v) => /^\d+\./.test(v) && v.split(".")[0] === AGJSON_VERSION.split(".")[0], {
    message: `AgJSON major-version mismatch (this SDK implements ${AGJSON_VERSION})`,
  });

// Shared envelope fields on EVERY AgInput variant (spec §3). `state` = shared-
// state echo (opaque, §11.1); `metadata` may carry namespaced runtime-replay
// handles (LangGraph `langgraph/threadId` / `langgraph/checkpointId`, A50).
const earlierEnvelope = {
  protocol: z.literal("agjson"),
  version: agjsonWireVersion,
  threadId: z.string(),
  turnId: z.string(),
  parentTurnId: z.string().optional(),
  capabilities: AgClientCapabilities.optional(),
  state: JsonValue.optional(),
  metadata: AgMeta.optional(),
};
const inputEnvelope = {
  ...earlierEnvelope,
  threadId: z.string().min(1, { abort: true }), // a receiver keys its record by it
  // What the receiver has to apply for the input to be accepted at all (§3.3). input-check.ts judges it first.
  require: z
    .array(z.string())
    .refine((entries) => entries.length > 0 && !entries.includes("") && new Set(entries).size === entries.length, { abort: true, message: "require is a list of one or more distinct names (spec §3.3)" })
    .optional(),
};
export const AgInputEnvelope = z.object(inputEnvelope);
export type AgInputEnvelope = z.infer<typeof AgInputEnvelope>;

/** The id a sender gives an input: 1 to 128 of `A-Z a-z 0-9 . _ -`, such as a UUID. */
export const AgInputId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, { abort: true });
export type AgInputId = z.infer<typeof AgInputId>;

// ─── SURFACE INTERACTION (spec §3 / §6 / §11.8 un-merge) ─────────────────────
// There is NO merged AgUiAction. A shared AgSurfaceEnvelope carries the
// correlation fields at the AgJSON layer (§1.3, §4 surface addressing) and five
// per-spec-faithful constructs (A2UI ×3, MCP Apps, OpenAI Apps) — each keeping
// its OWN frozen field names — form AgSurfaceInteraction.
// They stand only in `uiActions` of the earlier input kind `resume` (EARLIER_INPUTS), which a receiver still serves by
// the schema of its own revision. No event of the output holds one.

// Shared correlation envelope for ALL surface interactions (spec §3).
export const AgSurfaceEnvelope = z.object({
  surface: z.enum(["a2ui", "mcp-app", "openai-app"]),
  surfaceId: z.string(),
  toolCallId: z.string().optional(),
  turnId: z.string().optional(),
  threadId: z.string().optional(),
  _meta: AgMeta.optional(),
});
export type AgSurfaceEnvelope = z.infer<typeof AgSurfaceEnvelope>;
// Envelope fields spread into each surface-interaction arm. The `surface`
// literal is overridden per-arm (the discriminant), so it is omitted here.
const surfaceEnvelope = {
  surfaceId: z.string(),
  toolCallId: z.string().optional(),
  turnId: z.string().optional(),
  threadId: z.string().optional(),
  _meta: AgMeta.optional(),
};

// A2UI v1.0 client→server `action` (A2UI-frozen names VERBATIM, §0.4). `context`
// = the A2UI resolved data-bindings — the SOLE sanctioned Record<string, unknown>
// (map shape known: string keys; each value opaque per §0.1). `actionId` is
// REQUIRED when `wantResponse` is true (§3).
const a2uiSurfaceAction = z.object({
  ...surfaceEnvelope,
  surface: z.literal("a2ui"),
  a2uiMessage: z.literal("action"),
  name: z.string(),
  sourceComponentId: z.string(),
  timestamp: z.string(),
  context: z.record(z.string(), z.unknown()),
  wantResponse: z.boolean().optional(),
  actionId: z.string().optional(),
});
export const AgA2uiSurfaceAction = a2uiSurfaceAction.refine((v) => !(v.wantResponse === true && v.actionId === undefined), {
    abort: true,
    message: "wantResponse: true requires actionId (A2UI v1.0 action)",
    path: ["actionId"],
  });
export type AgA2uiSurfaceAction = z.infer<typeof AgA2uiSurfaceAction>;

// A2UI v1.0 client→server `functionResponse` (inbound leg of the server
// callFunction RPC). `value` is the opaque return value (§0.1).
export const AgA2uiFunctionResponse = z.object({
  ...surfaceEnvelope,
  surface: z.literal("a2ui"),
  a2uiMessage: z.literal("function-response"),
  functionCallId: z.string(),
  call: z.string(),
  value: JsonValue,
});
export type AgA2uiFunctionResponse = z.infer<typeof AgA2uiFunctionResponse>;

// A2UI v1.0 client→server `error` (Generic Error, upstream-faithful): carries
// EXACTLY ONE of surfaceId (surface-scoped) | functionCallId (function-call
// failure). `path` = JSON-Pointer; REQUIRED when code === "VALIDATION_FAILED".
export const AgA2uiError = z
  .object({
    ...surfaceEnvelope,
    surfaceId: z.string().optional(), // overrides the envelope: XOR with functionCallId
    surface: z.literal("a2ui"),
    a2uiMessage: z.literal("error"),
    functionCallId: z.string().optional(),
    code: z.string(),
    message: z.string(),
    path: z.string().optional(),
  })
  // An element refinement aborts, so a check that stops at the first failing
  // element stops here (an array of these is unbounded).
  .refine((v) => (v.surfaceId === undefined) !== (v.functionCallId === undefined), {
    abort: true,
    message: "AgA2uiError carries exactly one of surfaceId | functionCallId (A2UI v1.0 Generic Error)",
    path: ["surfaceId"],
  })
  .refine((v) => !(v.code === "VALIDATION_FAILED" && v.path === undefined), {
    abort: true,
    message: "VALIDATION_FAILED requires path (JSON-Pointer)",
    path: ["path"],
  });
export type AgA2uiError = z.infer<typeof AgA2uiError>;

// MCP Apps 2026-01-26 view→host RPCs (nested union on the verbatim JSON-RPC
// `method`). `content`/`structuredContent` kept VERBATIM (MCP-frozen, §0.4).
// ui/request-display-mode has NO modal mode (OpenAI-only).
// Core-MCP view→host plumbing (tools/call, resources/read, notifications/message) are host-mediated,
// never forwarded as AgMcpAppViewMessage; a view-initiated tools/call enters only as a client tool-result.
export const AgMcpAppViewMessage = z.discriminatedUnion("method", [
  z.object({
    ...surfaceEnvelope,
    surface: z.literal("mcp-app"),
    method: z.literal("ui/update-model-context"),
    params: z.object({ content: z.array(AgBlock).optional(), structuredContent: JsonValue.optional() }),
  }),
  z.object({
    ...surfaceEnvelope,
    surface: z.literal("mcp-app"),
    method: z.literal("ui/message"),
    params: z.object({
      role: z.literal("user"),
      content: z.object({ type: z.literal("text"), text: z.string() }),
    }),
  }),
  z.object({
    ...surfaceEnvelope,
    surface: z.literal("mcp-app"),
    method: z.literal("ui/request-display-mode"),
    params: z.object({ mode: z.enum(["inline", "pip", "fullscreen"]) }), // AgDisplayMode's order (the canonical export, defined below)
  }),
  z.object({
    ...surfaceEnvelope,
    surface: z.literal("mcp-app"),
    method: z.literal("ui/open-link"),
    params: z.object({ url: z.string() }),
  }),
]);
export type AgMcpAppViewMessage = z.infer<typeof AgMcpAppViewMessage>;

// OpenAI Apps SDK widget (window.openai) component→server RPCs (nested union on
// `method`). OpenAI-frozen names VERBATIM (§0.4). `callTool` is a SPEC-UNIQUE
// surface interaction, NOT the normalized tool-call. requestDisplayMode has NO
// modal mode. `toolResponseMetadata` is the OpenAI-only global echo (shared
// across all arms, so it is spread into each).
const openAiWidgetBase = {
  ...surfaceEnvelope,
  surface: z.literal("openai-app"),
  toolResponseMetadata: JsonValue.optional(),
};
export const AgOpenAiWidgetAction = z.discriminatedUnion("method", [
  z.object({ ...openAiWidgetBase, method: z.literal("setWidgetState"), widgetState: JsonValue }),
  z.object({
    ...openAiWidgetBase,
    method: z.literal("callTool"),
    name: z.string(),
    args: JsonValue,
    callId: z.string(),
  }),
  z.object({
    ...openAiWidgetBase,
    method: z.literal("sendFollowUpMessage"),
    prompt: z.string(),
    scrollToBottom: z.boolean().optional(),
  }),
  z.object({
    ...openAiWidgetBase,
    method: z.literal("requestDisplayMode"),
    mode: z.enum(["inline", "pip", "fullscreen"]),
    requestId: z.string(),
  }),
]);
export type AgOpenAiWidgetAction = z.infer<typeof AgOpenAiWidgetAction>;

// The surface-interaction union (spec §3 / §6). Element type of
// resume.uiActions[]. Discriminated on `surface`; the three A2UI legs narrow
// further on the inner `a2uiMessage` discriminant.
// Discriminated on `surface` FIRST, then each surface's own discriminant
// (a2uiMessage / method), so a validation issue names the member that is
// actually wrong: a plain z.union let every non-matching branch report its
// own `surface` literal, and the input check (input-check.ts) misclassified
// e.g. an mcp-app ui/open-link with a non-string url. Same members,
// same literals, same accepted values; only the failure path is exact.
export const AgSurfaceInteraction = z.discriminatedUnion("surface", [
  z.discriminatedUnion("a2uiMessage", [AgA2uiSurfaceAction, AgA2uiFunctionResponse, AgA2uiError]),
  AgMcpAppViewMessage,
  AgOpenAiWidgetAction,
]);
export type AgSurfaceInteraction = z.infer<typeof AgSurfaceInteraction>;
const looseSurfaceInteraction = z.discriminatedUnion("surface", [
  z.discriminatedUnion("a2uiMessage", [a2uiSurfaceAction, AgA2uiFunctionResponse, AgA2uiError]),
  AgMcpAppViewMessage,
  AgOpenAiWidgetAction,
]);

// A single client-executed tool-result flowing back IN (spec §3 `tool-result`
// kind `results[]`). The INPUT-side counterpart of the tool-result block; carries
// the 4 channels (§2.1) + async flags (`willContinue`/`scheduling`).
export const AgInputToolResult = z.object({
  toolCallId: z.string(),
  content: z.array(AgBlock),
  outcome: ToolOutcome.optional(),
  structuredContent: JsonValue.optional(),
  uiData: JsonValue.optional(),
  sideData: JsonValue.optional(),
  errorText: z.string().optional(),
  errorCode: z.string().optional(),
  providerMetadata: AgProviderMeta.optional(),
  toolMetadata: AgMeta.optional(),
  dynamic: z.boolean().optional(),
  pendingInput: AgPendingInput.optional(),
  isError: z.boolean().optional(),
  willContinue: z.boolean().optional(),
  scheduling: z.enum(["when_idle", "preempt", "silent"]).optional(),
  annotations: AgAnnotations.optional(),
  _meta: AgMeta.optional(),
});
export type AgInputToolResult = z.infer<typeof AgInputToolResult>;

// A list that a send can carry. An empty one carries nothing, as one that isn't there (spec §3).
const sent = <T extends z.ZodType>(one: T) => z.array(one).optional();
const hasAny = (...lists: (readonly unknown[] | undefined)[]): boolean => lists.some((list) => list !== undefined && list.length > 0);

// AgInput — what a sender gives a host (spec §3): a discriminated union on `kind`
// over the shared AgInputEnvelope.
export const AgInput = z.discriminatedUnion("kind", [
  z.object({
    ...inputEnvelope,
    kind: z.literal("start"),
    inputId: AgInputId.optional(), // the host supplies one when it is absent
    messages: z.array(AgMessage), // new messages only, never the history
    run: AgRunConfig.optional(),
  }),
  z
    .object({
      ...inputEnvelope,
      kind: z.literal("send"),
      inputId: AgInputId,
      forInputId: AgInputId.optional(), // the input whose questions and calls `answers` and `results` are for
      messages: sent(AgMessage),
      answers: sent(AgHitlAnswer),
      results: sent(AgInputToolResult),
    })
    .refine((v) => (v.forInputId !== undefined) === hasAny(v.answers, v.results), { abort: true, message: "an answer or a result names the input it is for, and nothing else does (spec §3)", path: ["forInputId"] })
    .superRefine((v, ctx) => {
      if (hasAny(v.messages, v.answers, v.results)) return;
      // The first list that is there and empty.
      const empty = (["messages", "answers", "results"] as const).filter((name) => v[name] !== undefined).slice(0, 1);
      ctx.addIssue({ code: "custom", message: "a send carries a message, an answer or a result (spec §3)", path: empty, continue: false });
    })
    // Each answer is for another question. The later one of two is named, so that a sender knows which to take out.
    .superRefine(({ answers = [] }, ctx) => {
      const seen = new Set<string>();
      const again = answers.findIndex(({ askId }) => seen.size === seen.add(askId).size);
      if (again >= 0) ctx.addIssue({ code: "custom", message: "two answers to one question (spec §3)", path: ["answers", again, "askId"] });
    }),
  // Asks that work ends. Opens no turn.
  z.object({
    ...inputEnvelope,
    kind: z.literal("stop"),
    inputId: AgInputId,
    target: z.discriminatedUnion("type", [
      z.object({ type: z.literal("inputs"), inputIds: z.array(AgInputId).min(1, { abort: true }) }),
      z.object({ type: z.literal("thread") }), // every open input of the thread that this sender may stop
    ]),
  }),
  // A message into a run that is going on. Opens no turn.
  z.object({
    ...inputEnvelope,
    kind: z.literal("interject"),
    inputId: AgInputId,
    intoInputId: AgInputId,
    messages: z.array(AgMessage).min(1, { abort: true }),
  }),
]);
export type AgInput = z.infer<typeof AgInput>;

// AgInput as it was through 1.0.0-rc.9, for a receiver that serves earlier
// revisions (spec §12). `strict: false` is 1.0.0-draft.8, which had no rule
// that an A2UI action with `wantResponse` has an `actionId`.
const earlierInput = (strict: boolean) =>
  z.discriminatedUnion("kind", [
    z.object({ ...earlierEnvelope, kind: z.literal("start"), messages: z.array(AgMessage), run: AgRunConfig.optional() }),
    z.object({ ...earlierEnvelope, kind: z.literal("resume"), answers: z.array(AgHitlAnswer).optional(), uiActions: z.array(strict ? AgSurfaceInteraction : looseSurfaceInteraction).optional() }),
    z.object({ ...earlierEnvelope, kind: z.literal("tool-result"), results: z.array(AgInputToolResult) }),
  ]);
export type AgEarlierInput = z.infer<ReturnType<typeof earlierInput>>;
/** The earlier revisions whose inputs {@link checkAgInput} can serve, each by its own schema. */
export const EARLIER_INPUTS: { readonly [revision: string]: z.ZodType<AgEarlierInput> } = Object.freeze({
  "1.0.0-draft.8": earlierInput(false),
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`1.0.0-rc.${i + 1}`, earlierInput(true)])),
});

// AgInputReceipt — what a receiver returns for every input (spec §3.4). It is no
// event: the host's own transport carries it.
export const AgInputRejectionClass = z.enum(["unknown-value", "major-mismatch", "malformed", "not-implemented", "not-open", "id-reused", "not-now"]);
export type AgInputRejectionClass = z.infer<typeof AgInputRejectionClass>;
const inputPath = z.array(z.union([z.string(), z.number()]));
const PLACED: ReadonlySet<AgInputRejectionClass> = new Set(["malformed", "unknown-value", "major-mismatch", "not-implemented"]);
export const AgInputReceipt = z.object({
  inputId: z.string().optional(), // absent only when a rejected input carried none
  status: z.enum(["accepted", "held", "duplicate", "rejected"]),
  rejection: z
    .object({
      class: AgInputRejectionClass,
      path: inputPath.optional(),
      entries: z.array(z.string()).optional(), // not-implemented only: every `require` entry the receiver does not implement
      message: z.string().optional(), // one fixed text per class, never a framework's
    })
    .optional(),
  notApplied: z.array(z.object({ path: inputPath })).optional(),
  // On the receipt of a stop: each input it was applied to. `running: false` is seen, never assumed.
  stopped: z.array(z.object({ inputId: z.string(), running: z.boolean().optional(), takenBack: z.literal(true).optional() })).optional(),
}).refine((v) => (v.status === "rejected") === (v.rejection !== undefined), { abort: true, message: "a receipt has a rejection exactly when it is rejected (spec §3.4)", path: ["rejection"] })
  // Where the fault stands. The other classes are about the state of a conversation, and not about a place in the input.
  .refine(({ rejection }) => rejection === undefined || rejection.path !== undefined || !PLACED.has(rejection.class), { abort: true, message: "a rejection of this class says where (spec §3.4)", path: ["rejection", "path"] });
export type AgInputReceipt = z.infer<typeof AgInputReceipt>;

// Surface display-mode enum (spec §4 `ui.display-mode`). Upstream OpenAI Apps
// DisplayMode = pip | inline | fullscreen; MCP Apps ui/request-display-mode has
// the same set. There is NO modal display mode (OpenAI's modal is the separate
// requestModal API, not carried here).
export const AgDisplayMode = z.enum(["inline", "pip", "fullscreen"]);
export type AgDisplayMode = z.infer<typeof AgDisplayMode>;

// Event base (spec §4): `seq` = per-invoke gap-free ordinal from 0 (INV-SEQ: backward only as a new invoke's 0-restart); `turnId` names the owning turn;
// `messageId` (when present) names the open message the event attaches to.
// Spread FIRST in each arm so an arm's required field overrides the optional base field.
const base = {
  seq: z.number(),
  id: z.string().optional(),
  turnId: z.string().optional(),
  messageId: z.string().optional(),
  parentId: z.string().optional(),
  _meta: AgMeta.optional(),
};

// AgEvent — the CLOSED discriminated union of all dotted/bare-noun event types
// (CORE + EXTENDED + ADVANCED, spec §9). The open `ext.<vendor>.<key>` vendor
// extension (§4/§12) CANNOT live in a discriminatedUnion (its `type` is an open
// template-literal, not a fixed literal), so it is a sibling `AgExtEvent` joined
// via `.or()` below. Kept as a named const for clarity.
export const AgClosedEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("turn.start"), threadId: z.string(), turnId: z.string(), trigger: AgTrigger.optional(), inputIds: z.array(z.string()).optional() }),
  z.object({
    ...base,
    type: z.literal("turn.done"),
    turnId: z.string(),
    outcome: AgOutcome,
    finishReason: AgFinishReason,
    finishReasonRaw: z.string().optional(), // the native finish value verbatim, e.g. when finishReason is "other"/"unknown" (§4, draft.4)
    usage: AgUsage.optional(), // EXTENDED — per-turn usage (spec §4)
    safety: z.array(AgSafety).optional(), // EXTENDED — safety signals (spec §4)
    messageId: z.string().optional(),
    messageMetadata: JsonValue.optional(), // Vercel usage accounting / A2UI snapshot (§4 / §11.1)
    taskState: z.string().optional(), // verbatim A2A TaskState with no outcome target (§2)
  }),
  z.object({
    ...base,
    type: z.literal("turn.error"),
    message: z.string(),
    code: z.string().optional(),
    retriable: z.boolean().optional(),
    usage: AgUsage.optional(), // EXTENDED — accrued usage on an interrupted turn (A1)
  }),
  z.object({ ...base, type: z.literal("turn.abort"), reason: z.string().optional() }),
  z.object({
    ...base,
    type: z.literal("error"),
    message: z.string(),
    code: z.string().optional(),
    retriable: z.boolean().optional(),
  }), // non-terminal advisory (spec §0.3 bare-noun event)
  z.object({
    ...base,
    type: z.literal("message.start"),
    id: z.string(),
    role: AgRole,
    turnId: z.string(),
    threadId: z.string(),
    stepId: z.string().optional(),
    extensions: z.array(z.string()).optional(), // foreign A2A active-extension URIs (§0.5)
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
    agentId: z.string().optional(),   // agent that produced this message (A2-additive)
    agentName: z.string().optional(), // human-readable agent name (A2-additive)
    agentRole: z.string().optional(), // role of the agent in the pipeline (A2-additive)
    noticeSource: AgNoticeSource.optional(), // role:"notice" only — injecting layer (spec §3, draft.2)
    model: z.string().optional(),     // model that produced this message (A2-additive)
  }),
  z.object({ ...base, type: z.literal("message.end"), id: z.string(), usage: AgUsage.optional() }), // usage = per-message token carrier (review #4)
  z.object({
    ...base,
    type: z.literal("text.start"),
    id: z.string(),
    role: z.literal("assistant").optional(),
    phase: z.string().optional(), // draft.4 open-string label, folds onto the block
    index: z.number().optional(),
    previousPartKind: z.string().optional(),
    providerMetadata: AgProviderMeta.optional(),
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
  }),
  z.object({
    ...base,
    type: z.literal("text.delta"),
    id: z.string(),
    delta: z.string(),
    providerMetadata: AgProviderMeta.optional(),
  }),
  z.object({
    ...base,
    type: z.literal("text.end"),
    id: z.string(),
    phase: z.string().optional(), // draft.4: REPLACES the start value when present
    providerMetadata: AgProviderMeta.optional(),
    // STREAMED-text citations carrier: citations for a streamed text
    // block arrive here (not as a duplicate id-less supplement block) and attach
    // to the sealed block named by `id` (spec §5 text.end row).
    citations: z.array(AgCitation).optional(),
  }),
  z.object({
    ...base,
    type: z.literal("content.block"),
    block: AgBlock,
    transient: z.boolean().optional(),
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
  }),
  z.object({
    ...base,
    type: z.literal("tool.start"),
    toolCallId: z.string(),
    name: z.string(),
    index: z.number().optional(),
    dynamic: z.boolean().optional(),
    serverName: z.string().optional(),
    providerExecuted: z.boolean().optional(),
    requiresApproval: z.boolean().optional(),
    approvalCallId: z.string().optional(), // the call that carried the request whose approval released this one; an empty one names no call
    title: z.string().optional(),
    toolMetadata: AgMeta.optional(),
    uiVisibility: z.array(z.enum(["model", "app"])).optional(),
    itemId: z.string().optional(),
    providerMetadata: AgProviderMeta.optional(),
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
    longRunning: z.boolean().optional(),   // hint: this tool call may take a long time (A2-additive)
  }),
  z.object({
    ...base,
    type: z.literal("tool.args.delta"),
    toolCallId: z.string(),
    delta: z.string(),
  }),
  z.object({
    ...base,
    type: z.literal("tool.args.assembled"),
    toolCallId: z.string(),
    input: JsonValue,
    signature: z.string().optional(), // Gemini tool-call signature rides here (replay-load-bearing)
    title: z.string().optional(),
    toolMetadata: AgMeta.optional(),
    providerMetadata: AgProviderMeta.optional(),
  }),
  z.object({
    ...base,
    type: z.literal("tool.done"),
    toolCallId: z.string(),
    messageId: z.string().optional(),
    content: z.array(AgBlock),
    outcome: ToolOutcome.optional(),
    isError: z.boolean().optional(),
    // ── ADVANCED tool-result channels (spec §2.1 / §4 / §9) — additive over CORE ──
    structuredContent: JsonValue.optional(),
    uiData: JsonValue.optional(),
    sideData: JsonValue.optional(),
    errorText: z.string().optional(),
    errorCode: z.string().optional(),
    providerMetadata: AgProviderMeta.optional(),
    toolMetadata: AgMeta.optional(),
    dynamic: z.boolean().optional(),
    pendingInput: AgPendingInput.optional(),
    executedInput: JsonValue.optional(), // output-only: the arguments that the call ran with
    skipSummarization: z.boolean().optional(), // output-only async flag (§2.2)
    more: z.boolean().optional(), // output-only async flag — more:true SETS preliminary (§2.2)
    preliminary: z.boolean().optional(), // vestigial; unread by reduce() — the block flag derives from `more` (§2.2)
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
  }),

  // ─── EXTENDED events (spec §4 / §9) ────────────────────────────────────────
  // ── REASONING ──
  z.object({
    ...base,
    type: z.literal("reasoning.start"),
    id: z.string(),
    mode: z.enum(["summarized", "full"]).optional(),
    phase: z.string().optional(), // draft.4 open-string label, folds onto the block
    partIndex: z.number().optional(),
    previousPartKind: z.string().optional(),
    providerMetadata: AgProviderMeta.optional(),
    itemId: z.string().optional(),
    candidateIndex: z.number().optional(), // absent ⇒ candidate 0 (§5 partitioning)
  }),
  z.object({
    ...base,
    type: z.literal("reasoning.delta"),
    id: z.string(),
    delta: z.string(),
    partIndex: z.number().optional(),
    providerMetadata: AgProviderMeta.optional(),
  }),
  z.object({
    ...base,
    type: z.literal("reasoning.end"),
    id: z.string(),
    provider: z.string().optional(),
    phase: z.string().optional(), // draft.4: REPLACES the start value when present
    providerMetadata: AgProviderMeta.optional(),
  }),
  // REPLACE — sets `opaque` on the reasoning block named by `id` (replay-load-bearing).
  z.object({
    ...base,
    type: z.literal("reasoning.opaque"),
    id: z.string(),
    kind: AgOpaqueKind,
    value: z.string(),
    provider: z.string().optional(),
    itemId: z.string().optional(),
  }),
  // ── STEP ──
  z.object({
    ...base,
    type: z.literal("step.start"),
    id: z.string(),
    stepName: z.string().optional(),
    turnId: z.string().optional(),
  }),
  z.object({
    ...base,
    type: z.literal("step.done"),
    id: z.string(),
    stepName: z.string().optional(),
    usage: AgUsage.optional(),
  }),
  // ── SUBAGENT / HANDOFF ── (subagent.start is the SOLE nested-turn opener)
  z.object({
    ...base,
    type: z.literal("subagent.start"),
    turnId: z.string(),
    parentTurnId: z.string(),
    toolCallId: z.string().optional(), // the tool call that started the nested turn
    agentId: z.string().optional(),
    agentName: z.string().optional(),
  }),
  z.object({ ...base, type: z.literal("subagent.done"), turnId: z.string(), parentTurnId: z.string() }),
  z.object({
    ...base,
    type: z.literal("handoff"), // bare-noun EVENT carve-out (spec §0.3)
    kind: z.enum(["transfer", "escalate"]).optional(),
    fromAgentId: z.string().optional(),
    toAgentId: z.string().optional(),
    toAgentName: z.string().optional(),
  }),
  // ── SOURCE ── (bare-noun EVENT carve-out, spec §0.3) — offset-citation bind target
  z.object({
    ...base,
    type: z.literal("source"),
    sourceId: z.string(),
    source: AgSourcePayload,
    chunkIndex: z.number().optional(),
    providerMetadata: AgProviderMeta.optional(),
  }),
  // ── PROMPT SAFETY ──
  z.object({
    ...base,
    type: z.literal("prompt.blocked"),
    reason: z.enum(["safety", "blocklist", "prohibited", "other"]),
    reasonRaw: z.string().optional(), // the native block reason verbatim, e.g. when reason is "other" (§4, draft.8)
    safety: z.array(AgSafety).optional(),
  }),
  // ── MESSAGE OPERATIONS ──
  // id="*" (REMOVE_ALL) requires turnId — enforced by superRefine on AgEvent (below).
  z.object({ ...base, type: z.literal("message.remove"),
    id: z.union([z.string(), z.literal("*")]),   // "*" = REMOVE_ALL
    turnId: z.string().optional() }),
  // ── MEMORY SIDE-CHANNEL ──
  // value and patch are both optional here; exactly-one invariant enforced by superRefine on AgEvent.
  z.object({ ...base, type: z.literal("memory.write"),
    scope: z.enum(["agent", "user", "skill", "thread"]),
    key: z.string().optional(),
    value: JsonValue.optional(), patch: JsonValue.optional(),  // exactly one — see superRefine
    reason: z.string().optional(), durable: z.boolean().optional() }),
  // ── GUARDRAIL EVALUATION (A2-additive; §0.3 closed set — `result` segment already reserved) ──
  z.object({
    ...base,
    type: z.literal("guardrail.result"),
    target: z.enum(["input", "output", "tool"]),
    passed: z.boolean(),
    action: z.enum(["block", "retry", "rewrite", "override", "terminate"]).optional(),
    reason: z.string().optional(),
    guardrailName: z.string().optional(),
    safety: z.array(AgSafety).optional(),
  }),
  // ── HITL (one family; spec §7) ──
  z.object({
    ...base,
    type: z.literal("hitl.ask"),
    askId: z.string(),
    kind: AgAskKind,
    message: z.string().optional(),
    schema: JsonValue.optional(),
    choices: z.array(AgChoice).optional(),
    grantModes: z.array(AgGrantMode).optional(), // declared accept variants (spec §7, draft.2)
    authConfig: AgAuthConfig.optional(),
    url: z.string().optional(),
    toolCallId: z.string().optional(),
    continuation: z.enum(["resume", "turn"]).optional(),
    reason: z.string().optional(),
    metadata: AgMeta.optional(),
    requestState: z.string().optional(),
    inputKey: z.string().optional(),
    duringRun: z.boolean().optional(),
    token: z.string().optional(),
    expiresAt: z.string().optional(),
  }),

  // ─── ADVANCED events (spec §4 / §9) ────────────────────────────────────────
  // ── OPAQUE / ADVANCED STATE PASSTHROUGH (LangGraph values/updates) ──
  // `snapshot` = full graph-state dict ("values" stream mode); REPLACE on fold (§5).
  z.object({ ...base, type: z.literal("state.snapshot"), snapshot: JsonValue }),
  // `patch` = an RFC-6902 JSON Patch array OR a key-replace object (each top-level key
  // replaces the state's key whole, draft.4 §5; ADK's actions.stateDelta is one).
  z.object({ ...base, type: z.literal("state.delta"), patch: JsonValue }),
  // ── STREAMED ARTIFACTS (A2A) — side-channel landing (§5) ──
  z.object({
    ...base,
    type: z.literal("artifact.start"),
    artifactId: z.string(),
    turnId: z.string(),
    threadId: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    extensions: z.array(z.string()).optional(),
  }),
  z.object({
    ...base,
    type: z.literal("artifact.delta"),
    artifactId: z.string(),
    part: AgBlock,
    append: z.boolean(),
  }),
  z.object({ ...base, type: z.literal("artifact.end"), artifactId: z.string(), lastChunk: z.literal(true) }),
  // ── RECONNECT / RESYNC ── resync; REPLACE messages; turns/artifacts REPLACE per-container
  // conditionally — only when the snapshot carries them; omitted containers are PRESERVED (§5).
  // memory REPLACES ONLY scope="thread" records; cross-thread (agent/user/skill) are untouched.
  z.object({
    ...base,
    type: z.literal("messages.snapshot"),
    messages: z.array(AgMessage),
    turns: z.array(AgTurnRecord).optional(),
    artifacts: z.array(AgArtifact).optional(),
    memory: z.array(AgMemoryRecord).optional(),
    inputs: z.array(AgInputRecord).optional(),
    lateResults: z.array(AgLateResult).optional(),
  }),
  // ── REPORTS ABOUT WORK ── neither has an owning turn (§5.0 INV-OWNER).
  z.object({ ...base, type: z.literal("input.update"), threadId: z.string(), inputs: z.array(AgInputStanding) }), // a host's event, never a normalizer's
  z.object({
    ...base,
    type: z.literal("tool.late.result"),
    threadId: z.string(),
    toolCallId: z.string(),
    resultMessageId: z.string().optional(),
    status: z.enum(["completed", "failed", "stopped", "unknown"]),
    statusRaw: z.string().optional(),
    content: z.array(AgBlock).optional(),
  }),
  // ── CAPABILITY NEGOTIATION (agent→client, first turn) ──
  z.object({ ...base, type: z.literal("agent.capabilities"), capabilities: AgCapabilities }),
  // ── MESSAGE METADATA ── merge into the message named by messageId (open assistant message when absent).
  z.object({ ...base, type: z.literal("message.metadata"), messageId: z.string().optional(), metadata: AgMeta }),
  // ── MANDATORY DISPLAY (ToS) ── recorded on the turn, MUST NOT be dropped (§5).
  z.object({ ...base, type: z.literal("display.required"), provider: z.string(), html: z.string() }),
]);

// AgClosedEventType — the TypeScript-level discriminated union of all closed event
// members. Exported for consumers (e.g. the reduce() fold) that must switch on
// ev.type after ruling out the open AgExtEvent arm: the AgExtEvent catchall(JsonValue)
// index signature widens every field on the AgEvent union, so callers that need proper
// field narrowing should narrow (via a type guard) to AgClosedEventType after an ext-pattern guard.
export type AgClosedEventType = z.infer<typeof AgClosedEvent>;

// Open namespaced vendor-extension event `ext.<vendor>.<key>` (spec §4 / §9 / §12,
// RFC-6648: no `x-` prefix). A discriminatedUnion can't hold an open template-literal
// discriminant, so this is a sibling object validated on the `type` regex, with the
// extra `[k]: unknown` keys constrained to `JsonValue` via `.catchall`.
export const AgExtEvent = z
  .object({
    ...base,
    type: z.string().regex(/^ext\.[^.]+\..+$/),
  })
  .catchall(JsonValue);
export type AgExtEvent = z.infer<typeof AgExtEvent>;

// AgEvent = the closed discriminated union OR the open ext event. A bare unknown
// `type` (e.g. {type:"nope"}) matches neither arm and still REJECTS.
// Cross-field invariants live here (discriminatedUnion arms cannot carry .refine —
// it would produce ZodEffects, breaking the discriminatedUnion):
//   (1) message.remove id="*" (REMOVE_ALL) requires turnId
//   (2) memory.write requires exactly one of value | patch
export const AgEvent = AgClosedEvent.or(AgExtEvent).superRefine((ev, ctx) => {
  if (ev.type === "message.remove" && ev.id === "*" && ev.turnId === undefined)
    ctx.addIssue({ code: "custom", message: "message.remove id='*' (REMOVE_ALL) requires turnId" });
  if (ev.type === "memory.write" && (ev.value !== undefined) === (ev.patch !== undefined))
    ctx.addIssue({ code: "custom", message: "memory.write requires exactly one of value | patch" });
});
export type AgEvent = z.infer<typeof AgEvent>;
