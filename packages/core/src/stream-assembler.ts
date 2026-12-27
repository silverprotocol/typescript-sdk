/**
 * StreamAssembler — the shared engine that turns per-framework event bursts into a
 * coherent turn stream: synthesizes `turn.start` for the first message in an unseen
 * turn, emits subagent lifecycle, and enforces turn-scoped monotonic seq. Used by
 * the stateful `Normalizer` implementations in `@silverprotocol/<framework>` packages.
 *
 * Generalised from a reference host's stream assembler (spec §8.2 / §16).
 *
 * Invariants enforced:
 *  I1  – `turn.start` synthesized when `openMessage` is called for an unseen turnId
 *  I5  – seq is a turn-scoped monotonic counter (never calls Date.now/Math.random)
 *  I7  – `flush()` emits `message.end` for each dangling open message in insertion order
 *
 * Fix: subagent-turn-double-open / subagent-turnstart-ordering
 *  `subagentStart` and `openTurn` both call `#seenTurns.add(turnId)` so a subsequent
 *  `openMessage` does NOT synthesize a spurious `turn.start` for an already-opened nested turn.
 */

import { NORMALIZER_ERROR_MESSAGE } from "./atomic-push.js";
import { fitsSchema, INVALID_EVENT_CODE, subjectsOf, withFittingExtras } from "./emit-check.js";
import type { AgEvent, AgClosedEventType, AgTrigger, AgUsage, AgRole, AgNoticeSource, AgBlock, AgOpaqueKind, AgProviderMeta, AgCitation, JsonValue } from "./agjson.js";
import { withoutOwnProtoMember } from "./copy-json.js";

// Extracted closed-event arm types (no `as` casts — Extract keeps types typed at source).
type TurnStartEvent    = Extract<AgClosedEventType, { type: "turn.start" }>;
type TurnDoneEvent     = Extract<AgClosedEventType, { type: "turn.done" }>;
type TurnErrorEvent    = Extract<AgClosedEventType, { type: "turn.error" }>;
type MessageStartEvent = Extract<AgClosedEventType, { type: "message.start" }>;
type MessageEndEvent   = Extract<AgClosedEventType, { type: "message.end" }>;
type SubagentStartEvent = Extract<AgClosedEventType, { type: "subagent.start" }>;
type SubagentDoneEvent  = Extract<AgClosedEventType, { type: "subagent.done" }>;
type TurnAbortEvent     = Extract<AgClosedEventType, { type: "turn.abort" }>;

// T2 content/tool/reasoning event arm types.
type TextStartEvent          = Extract<AgClosedEventType, { type: "text.start" }>;
type TextDeltaEvent          = Extract<AgClosedEventType, { type: "text.delta" }>;
type TextEndEvent            = Extract<AgClosedEventType, { type: "text.end" }>;
type ReasoningStartEvent     = Extract<AgClosedEventType, { type: "reasoning.start" }>;
type ReasoningDeltaEvent     = Extract<AgClosedEventType, { type: "reasoning.delta" }>;
type ReasoningEndEvent       = Extract<AgClosedEventType, { type: "reasoning.end" }>;
type ReasoningOpaqueEvent    = Extract<AgClosedEventType, { type: "reasoning.opaque" }>;
type ToolStartEvent          = Extract<AgClosedEventType, { type: "tool.start" }>;
type ToolArgsDeltaEvent      = Extract<AgClosedEventType, { type: "tool.args.delta" }>;
type ToolArgsAssembledEvent  = Extract<AgClosedEventType, { type: "tool.args.assembled" }>;
type ToolDoneEvent           = Extract<AgClosedEventType, { type: "tool.done" }>;
type ContentBlockEvent       = Extract<AgClosedEventType, { type: "content.block" }>;

/** Distributes `Omit` over a union so each arm keeps its exact shape. */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/**
 * A complete closed event awaiting only the engine-owned `seq`. Widened with
 * `turnId?`/`messageId?` — schema-faithful per the §4 base envelope (every
 * `AgClosedEventType` arm spreads `...base`, which already carries both), but
 * `DistributiveOmit` over the union does not surface them uniformly to callers
 * (e.g. `emit()`'s `ev.turnId` read) without this alias-level annotation.
 *
 * @beta
 */
export type SeqlessEvent = DistributiveOmit<AgClosedEventType, "seq"> & {
  turnId?: string;
  messageId?: string;
};

/**
 * Fields for `toolStart`: the tool.start arm minus base envelope fields.
 *
 * @beta
 */
export type ToolStartFields = Omit<ToolStartEvent, "type" | "seq" | "turnId">;

/**
 * Fields for `toolDone`: the tool.done arm minus base envelope fields + optional turnId for backfill.
 *
 * @beta
 */
export type ToolDoneFields = Omit<ToolDoneEvent, "type" | "seq"> & { turnId?: string };

/**
 * Fields required by `openMessage`. Mirrors the load-bearing fields on `message.start`.
 *
 * @beta
 */
export interface OpenMessageFields {
  id: string;
  role: AgRole;
  turnId: string;
  threadId: string;
  stepId?: string;
  agentId?: string;
  agentName?: string;
  agentRole?: string;
  noticeSource?: AgNoticeSource; // role:"notice" only (spec §3, draft.2)
  model?: string;
}

/**
 * Fields required by `closeTurnDone`.
 *
 * @beta
 */
export type TurnDoneFields = Omit<TurnDoneEvent, "type" | "seq" | "turnId">;

/** Stateful push/flush interface implemented by concrete Normalizer facets. */
export interface Normalizer {
  // `unknown`, not `JsonValue`: callers feed their framework's *live* native
  // events (e.g. OpenAI `RunStreamEvent`, ADK `Event`) whose static types aren't
  // structurally `JsonValue`. Each `push` structurally guards the input at
  // runtime and routes anything unrecognized to a lossless `unparsed` channel.
  push(native: unknown): AgEvent[];
  flush(): AgEvent[];
}

// ─────────────────────────────────────────────────────────────────────────────

// Reserved AgEvent envelope keys — a vendor ext payload must not clobber these.
const RESERVED_EXT_KEYS = new Set<string>([
  "seq",
  "type",
  "id",
  "turnId",
  "messageId",
  "parentId",
  "_meta",
]);

/**
 * An opaque {@link StreamAssembler.checkpoint} value: restore it with {@link StreamAssembler.rollback}.
 *
 * @beta
 */
export interface AssemblerCheckpoint {
  readonly seq: number;
  readonly seenTurns: ReadonlySet<string>;
  readonly openTurns: ReadonlySet<string>;
  readonly closedTurns: ReadonlySet<string>;
  readonly openMessages: ReadonlyMap<string, { turnId: string }>;
  readonly msgTurn: ReadonlyMap<string, string>;
  readonly lastTurn: string | undefined;
  readonly turnStack: readonly (string | undefined)[];
  readonly cumulative: ReadonlyMap<string, string>;
  readonly unsent: ReadonlySet<string>;
  readonly bufferLength: number;
}

/**
 * The seq, turn and message bookkeeping a normalizer emits through: it stamps `seq`, opens and closes turns and messages, and backfills ids.
 *
 * @beta
 */
export class StreamAssembler {
  // Turn-scoped monotonic sequence counter (never calls Date.now/Math.random).
  #seq = 0;

  // turnIds already introduced (via openTurn, subagentStart, or synthesized by openMessage).
  // Once a turn is seen, openMessage will NOT synthesize a duplicate turn.start.
  #seenTurns = new Set<string>();

  // turnIds currently OPEN (opened, not yet closed) — insertion order (JS Sets
  // iterate in insertion order). Bookkept in the single emit funnel `#emit` so
  // EVERY turn-lifecycle event (sugar primitives + raw `emit()`) keeps it correct.
  // Drives `flush()`'s INV-FLUSH turn.abort closure.
  #openTurns = new Set<string>();

  // turnIds whose terminal (turn.done / turn.error / turn.abort, or a nested
  // turn's subagent.done) has been emitted. A closed turn stays closed: a later
  // merging turn.start or subagent.start naming it never puts it back in
  // #openTurns (the reducer's INV-MSG rule: such a start merges fields and does
  // not reopen the turn), so flush() can never emit a second terminal for it.
  #closedTurns = new Set<string>();

  // Insertion-ordered map of open messageId → its owning turnId.
  // Used by flush() to close dangling messages in the order they were opened.
  #openMessages = new Map<string, { turnId: string }>();

  // messageId → turnId map (populated in openMessage): used by content/tool events
  // to backfill turnId from the owning message when the event carries no turnId.
  // Mirrors a reference host's StreamAssembler #msgTurn.
  #msgTurn = new Map<string, string>();

  // The most recent turnId introduced by any turn-opening event (openTurn,
  // openMessage, subagentStart). Fallback for content events that carry neither
  // turnId nor messageId (e.g. an orphan tool.done). Mirrors a reference host's #lastTurn.
  #lastTurn: string | undefined = undefined;

  // Stack of #lastTurn snapshots, one pushed per subagentStart and popped by
  // the matching subagentDone. The OLD owner-fallback (a reference host found
  // its defect) reused the wire-visible `parentTurnId` argument directly
  // as the restored owner, but a facet's `parentTurnId` label (e.g. claude's
  // synthetic `turn_${toolCallId}` Task-tool cross-ref) MAY never have been
  // opened as a real turn — reusing it fabricated a phantom turn and corrupted
  // the subagent's own threadId derivation downstream. The stack instead
  // restores the ENCLOSING turn that was actually current when the subagent
  // opened, independent of whatever label the wire carries.
  #turnStack: (string | undefined)[] = [];

  // Per-id cumulative delta buffer: tracks the last full incoming string per
  // content stream id. `textDelta`/`reasoningDelta`/`toolArgsDelta` with
  // `{cumulative:true}` slice off the prior to emit only the new suffix.
  // Claude never sends cumulative on Slice 0 — exercised by unit tests only.
  #cumulative = new Map<string, string>();

  // What was opened by an event that didn't fit the schema: messages, tool calls
  // and blocks no client has heard of.
  #unsent = new Set<string>();

  // Internal buffer that collects emitted events until drain() is called.
  #buffer: AgEvent[] = [];

  // ── Internal helpers ────────────────────────────────────────────────────────

  /** Allocate the next monotonic seq counter value. */
  #nextSeq(): number {
    return this.#seq++;
  }

  /** Emit one closed event into the buffer. False when an `error` event took its place. */
  #emit(given: AgClosedEventType): boolean {
    // §13.7: an emitted event holds no own `__proto__` member at any depth. The
    // copy rebuilds only when a node holds one, and never mutates the caller's
    // values; a class instance rides by reference.
    const ev = this.#buffered(withoutOwnProtoMember(given));
    if (ev === undefined) return false;
    // Turn-lifecycle bookkeeping (INV-TURN / INV-FLUSH). `#emit` is the
    // single funnel every primitive (and the raw `emit()` base primitive) routes
    // through, so this is the one place that can never miss a turn open/close.
    switch (ev.type) {
      case "turn.start":
      case "subagent.start":
        if (!this.#closedTurns.has(ev.turnId)) this.#openTurns.add(ev.turnId);
        break;
      case "turn.done":
      case "turn.error":
      case "turn.abort": {
        const closed = ev.turnId ?? this.#lastTurn;
        if (closed !== undefined) {
          this.#openTurns.delete(closed);
          this.#closedTurns.add(closed);
        }
        break;
      }
      case "subagent.done":
        this.#openTurns.delete(ev.turnId);
        this.#closedTurns.add(ev.turnId);
        break;
      default:
        break;
    }
    return true;
  }

  /** Emit one AgExtEvent into the buffer (open template-literal type). */
  #emitExt(ev: AgEvent): void {
    this.#buffered(withoutOwnProtoMember(ev));
  }

  /**
   * Put `ev` in the buffer as it may leave (SPEC §0.2: a producer emits only
   * what fits the schema), and return it, or undefined when it may not. An
   * extra that doesn't fit is left out, so that it doesn't cost a turn its
   * close, and an `error` event goes before it. Only a usage counter that doesn't fit
   * is left out without one. The close of a turn also gets a stand-in for a
   * reason or message that doesn't fit. An event that doesn't fit without
   * its extras is replaced by an `error` event in its own place in the order,
   * and what later goes on with the message, call or block it would have opened
   * is not sent.
   * It then counts as not sent: a turn whose close was replaced stays open here
   * too, and flush() closes it.
   */
  #buffered<E extends AgEvent>(ev: E): E | undefined {
    const { opens, names } = subjectsOf(ev);
    if (names.some((s) => this.#unsent.has(s))) {
      // It goes on with something that was never sent, and would stop a client.
      // The `error` event in the place of the opening is its sign too.
      if (opens !== undefined) this.#unsent.add(opens);
      this.#seq = ev.seq;
      return undefined;
    }
    if (fitsSchema(ev)) {
      if (opens !== undefined) this.#unsent.delete(opens);
      this.#buffer.push(ev);
      return ev;
    }
    const fit = withFittingExtras(ev);
    if (fit === undefined) {
      if (opens !== undefined) this.#unsent.add(opens);
      this.#buffer.push(this.#invalidEvent(ev, ev.seq));
      return undefined;
    }
    if (!fit.reported) {
      this.#buffer.push(fit.ev);
      return fit.ev;
    }
    // The report goes first: nothing may stand between a nested turn's close and
    // its subagent.done, and a client may stop listening at the last turn's close.
    const later: E = { ...fit.ev, seq: this.#nextSeq() };
    this.#buffer.push(this.#invalidEvent(ev, ev.seq), later);
    return later;
  }

  /** Says that something didn't fit, and nothing of what it was. */
  #invalidEvent(ev: AgEvent, seq: number): AgEvent {
    const turnId: unknown = "turnId" in ev ? ev.turnId : undefined;
    return { type: "error", message: NORMALIZER_ERROR_MESSAGE, code: INVALID_EVENT_CODE, ...(typeof turnId === "string" ? { turnId } : {}), seq };
  }

  /** Ensure a turn.start has been emitted for `turnId`. If not seen, synthesize one. */
  #ensureTurn(turnId: string, threadId: string, opts?: { trigger?: AgTrigger }): void {
    if (this.#seenTurns.has(turnId)) return;
    this.#seenTurns.add(turnId);
    const ev: TurnStartEvent = {
      type: "turn.start",
      seq: this.#nextSeq(),
      turnId,
      threadId,
      ...(opts?.trigger !== undefined ? { trigger: opts.trigger } : {}),
    };
    this.#emit(ev);
  }

  /**
   * Resolve a turnId for a content/tool event: explicit field → owning message's
   * turnId (#msgTurn) → current open turn (#lastTurn).
   * Mirrors a reference host's `withTurnId` + `#msgTurn`/`#lastTurn` resolution order.
   */
  #resolveTurnId(explicitTurnId: string | undefined, messageId: string | undefined): string | undefined {
    if (explicitTurnId !== undefined) return explicitTurnId;
    if (messageId !== undefined) {
      const fromMsg = this.#msgTurn.get(messageId);
      if (fromMsg !== undefined) return fromMsg;
    }
    return this.#lastTurn;
  }

  /**
   * Apply de-cumulation for a content delta with `cumulative:true`.
   * Slices off `prior.length` from the incoming string and updates the buffer.
   * When cumulative is absent/false, returns the delta verbatim.
   */
  #deCumulate(id: string, incoming: string, cumulative: boolean | undefined): string {
    if (!cumulative) return incoming;
    const prior = this.#cumulative.get(id) ?? "";
    const delta = incoming.slice(prior.length);
    this.#cumulative.set(id, incoming);
    return delta;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Explicitly open a turn. Emits `turn.start` and seeds `#seenTurns` so a
   * following `openMessage` does NOT synthesize a duplicate.
   * Delegates to `#ensureTurn` so the synthesis path lives in one place.
   */
  openTurn(turnId: string, threadId: string, opts?: { trigger?: AgTrigger }): void {
    if (this.#seenTurns.has(turnId) && opts?.trigger !== undefined) {
      // A trigger for a turn already introduced is not dropped: a later
      // turn.start naming a seen turn merges its fields (INV-TURN), so the
      // trigger reaches the turn record. A closed turn stays closed (#emit).
      const ev: TurnStartEvent = { type: "turn.start", seq: this.#nextSeq(), turnId, threadId, trigger: opts.trigger };
      this.#emit(ev);
    } else {
      this.#ensureTurn(turnId, threadId, opts);
    }
    this.#lastTurn = turnId;
  }

  /** Close a turn successfully. */
  closeTurnDone(turnId: string, fields: TurnDoneFields): void {
    const ev: TurnDoneEvent = { type: "turn.done", seq: this.#nextSeq(), turnId, ...fields };
    this.#emit(ev);
  }

  /** Close a turn with an error. `usage` carries accrued usage on the interrupted turn (A1). */
  closeTurnError(
    turnId: string,
    fields: { message: string; code?: string; retriable?: boolean; usage?: AgUsage },
  ): void {
    const ev: TurnErrorEvent = {
      type: "turn.error",
      seq: this.#nextSeq(),
      turnId,
      ...fields,
    };
    this.#emit(ev);
  }

  /**
   * Open a message stream. Auto-synthesizes `turn.start` iff `turnId` is unseen (I1).
   * Records turnId in #msgTurn and updates #lastTurn for downstream backfill.
   */
  openMessage(fields: OpenMessageFields): void {
    const { id, turnId, threadId, ...rest } = fields;
    // I1: synthesize turn.start if this turn hasn't been opened yet.
    this.#ensureTurn(turnId, threadId);
    // Update #lastTurn and #msgTurn for content/tool backfill.
    this.#lastTurn = turnId;
    this.#msgTurn.set(id, turnId);
    // Emit message.start.
    const ev: MessageStartEvent = {
      type: "message.start",
      seq: this.#nextSeq(),
      id,
      turnId,
      threadId,
      ...rest,
    };
    // Track as an open message.
    if (this.#emit(ev)) this.#openMessages.set(id, { turnId });
  }

  /** Close a message stream. */
  closeMessage(id: string, usage?: AgUsage): void {
    this.#openMessages.delete(id);
    const ev: MessageEndEvent = {
      type: "message.end",
      seq: this.#nextSeq(),
      id,
      ...(usage !== undefined ? { usage } : {}),
    };
    this.#emit(ev);
  }

  /**
   * Record a subagent turn start. Emits `subagent.start` AND seeds `#seenTurns`
   * so a following `openMessage` for the same turnId does NOT produce a spurious
   * `turn.start` (fix: subagent-turn-double-open / subagent-turnstart-ordering).
   */
  subagentStart(turnId: string, parentTurnId: string): void {
    // Snapshot the CURRENT owner before switching into the
    // nested turn, so the matching subagentDone can restore it verbatim —
    // never the (possibly synthetic) `parentTurnId` wire label.
    this.#turnStack.push(this.#lastTurn);
    this.#seenTurns.add(turnId);
    this.#lastTurn = turnId;
    const ev: SubagentStartEvent = {
      type: "subagent.start",
      seq: this.#nextSeq(),
      turnId,
      parentTurnId,
    };
    this.#emit(ev);
  }

  /** Record a subagent turn done. */
  subagentDone(turnId: string, parentTurnId: string): void {
    const ev: SubagentDoneEvent = {
      type: "subagent.done",
      seq: this.#nextSeq(),
      turnId,
      parentTurnId,
    };
    this.#emit(ev);
    // INV-OWNER (this supersedes the earlier reuse of the parentTurnId argument):
    // restored to the ENCLOSING turn that was current when the subagent
    // opened — never the wire parentTurnId label, which MAY be a synthetic
    // cross-ref (e.g. claude's `turn_${toolCallId}`) that was never opened as
    // a real turn. Fall back to the parentTurnId arg only when the stack is
    // empty (defensive — should not happen for a well-formed start/done pair).
    this.#lastTurn = this.#turnStack.length > 0 ? this.#turnStack.pop() : parentTurnId;
  }

  // ── TEXT primitives ─────────────────────────────────────────────────────────

  /** Emit `text.start` for a new text content stream. */
  textStart(
    id: string,
    messageId: string,
    fields?: { role?: "assistant"; providerMetadata?: AgProviderMeta; phase?: string },
  ): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: TextStartEvent = {
      type: "text.start",
      seq: this.#nextSeq(),
      id,
      messageId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(fields?.role !== undefined ? { role: fields.role } : {}),
      ...(fields?.phase !== undefined ? { phase: fields.phase } : {}), // draft.4 open-string label
      ...(fields?.providerMetadata !== undefined ? { providerMetadata: fields.providerMetadata } : {}),
    };
    this.#emit(ev);
  }

  /** Emit `text.delta`. With `{cumulative:true}` de-cumulates against the prior buffer. */
  textDelta(id: string, messageId: string, delta: string, opts?: { cumulative?: boolean }): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const emitDelta = this.#deCumulate(id, delta, opts?.cumulative);
    const ev: TextDeltaEvent = {
      type: "text.delta",
      seq: this.#nextSeq(),
      id,
      messageId,
      delta: emitDelta,
      ...(turnId !== undefined ? { turnId } : {}),
    };
    this.#emit(ev);
  }

  /**
   * Emit `text.end` for a finished text content stream. `fields.citations` is the
   * STREAMED-text citations carrier: a normalizer passes citations for
   * this block here — never as a duplicate id-less supplement block — and `reduce()`
   * attaches them to the sealed block named by `id`.
   */
  textEnd(
    id: string,
    messageId: string,
    fields?: { providerMetadata?: AgProviderMeta; citations?: AgCitation[]; phase?: string },
  ): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: TextEndEvent = {
      type: "text.end",
      seq: this.#nextSeq(),
      id,
      messageId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(fields?.phase !== undefined ? { phase: fields.phase } : {}), // draft.4: replaces the start value
      ...(fields?.providerMetadata !== undefined ? { providerMetadata: fields.providerMetadata } : {}),
      ...(fields?.citations !== undefined ? { citations: fields.citations } : {}),
    };
    this.#emit(ev);
  }

  // ── REASONING primitives ────────────────────────────────────────────────────

  /** Emit `reasoning.start` for a new reasoning stream. */
  reasoningStart(id: string, messageId: string, opts?: { mode?: "summarized" | "full"; phase?: string }): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: ReasoningStartEvent = {
      type: "reasoning.start",
      seq: this.#nextSeq(),
      id,
      messageId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
      ...(opts?.phase !== undefined ? { phase: opts.phase } : {}), // draft.4 open-string label
    };
    this.#emit(ev);
  }

  /**
   * Emit `reasoning.delta`. With `{cumulative:true}` de-cumulates against the
   * prior buffer. `opts.providerMetadata` rides the delta verbatim — the home
   * for a provider's per-chunk, replay-load-bearing reasoning metadata; absent
   * ⇒ no key. Host-only telemetry does NOT belong here: e.g. the Claude CLI's
   * per-delta `estimated_tokens` rides `_meta`. This sugar has no `_meta`
   * option, so a facet raw-emits the delta for that case.
   */
  reasoningDelta(
    id: string,
    messageId: string,
    delta: string,
    opts?: { cumulative?: boolean; providerMetadata?: AgProviderMeta },
  ): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const emitDelta = this.#deCumulate(id, delta, opts?.cumulative);
    const ev: ReasoningDeltaEvent = {
      type: "reasoning.delta",
      seq: this.#nextSeq(),
      id,
      messageId,
      delta: emitDelta,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(opts?.providerMetadata !== undefined ? { providerMetadata: opts.providerMetadata } : {}),
    };
    this.#emit(ev);
  }

  /** Emit `reasoning.end` for a finished reasoning stream. */
  reasoningEnd(id: string, messageId: string, opts?: { provider?: string; phase?: string }): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: ReasoningEndEvent = {
      type: "reasoning.end",
      seq: this.#nextSeq(),
      id,
      messageId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
      ...(opts?.phase !== undefined ? { phase: opts.phase } : {}), // draft.4: replaces the start value
    };
    this.#emit(ev);
  }

  /** Emit `reasoning.opaque` to set the opaque blob on a reasoning block. */
  reasoningOpaque(
    id: string,
    messageId: string,
    fields: { kind: AgOpaqueKind; value: string; provider?: string },
  ): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: ReasoningOpaqueEvent = {
      type: "reasoning.opaque",
      seq: this.#nextSeq(),
      id,
      messageId,
      kind: fields.kind,
      value: fields.value,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(fields.provider !== undefined ? { provider: fields.provider } : {}),
    };
    this.#emit(ev);
  }

  // ── TOOL primitives ─────────────────────────────────────────────────────────

  /**
   * Emit `tool.start`. `fields` is `Omit<ToolStartEvent, "type"|"seq"|"turnId">`;
   * turnId is backfilled from the owning message (via fields.messageId) or #lastTurn.
   */
  toolStart(fields: ToolStartFields): void {
    const turnId = this.#resolveTurnId(undefined, fields.messageId);
    const ev: ToolStartEvent = {
      type: "tool.start",
      seq: this.#nextSeq(),
      ...(turnId !== undefined ? { turnId } : {}),
      ...fields,
    };
    this.#emit(ev);
  }

  /** Emit `tool.args.delta`. With `{cumulative:true}` de-cumulates against the prior buffer. */
  toolArgsDelta(toolCallId: string, delta: string, opts?: { cumulative?: boolean }): void {
    const emitDelta = this.#deCumulate(toolCallId, delta, opts?.cumulative);
    const ev: ToolArgsDeltaEvent = {
      type: "tool.args.delta",
      seq: this.#nextSeq(),
      toolCallId,
      delta: emitDelta,
    };
    this.#emit(ev);
  }

  /**
   * Emit `tool.args.assembled` with the fully assembled input object. An
   * optional `providerMetadata` rides the event (the reducer merges it by key
   * onto the tool-call block): the home for a replay-load-bearing vendor fact
   * known only once the call is complete. Absent ⇒ no key, byte-identical.
   */
  toolArgsAssembled(
    toolCallId: string,
    input: JsonValue,
    fields?: { signature?: string; providerMetadata?: AgProviderMeta },
  ): void {
    const ev: ToolArgsAssembledEvent = {
      type: "tool.args.assembled",
      seq: this.#nextSeq(),
      toolCallId,
      input,
      ...(fields?.signature !== undefined ? { signature: fields.signature } : {}),
      ...(fields?.providerMetadata !== undefined ? { providerMetadata: fields.providerMetadata } : {}),
    };
    this.#emit(ev);
  }

  /**
   * Emit `tool.done`. `fields` may include an optional `turnId` (for the orphan
   * case where no owning message is known). When absent, backfills from
   * fields.messageId → #msgTurn → #lastTurn.
   */
  toolDone(fields: ToolDoneFields): void {
    const { turnId: explicitTurnId, ...rest } = fields;
    const turnId = this.#resolveTurnId(explicitTurnId, fields.messageId);
    const ev: ToolDoneEvent = {
      type: "tool.done",
      seq: this.#nextSeq(),
      ...(turnId !== undefined ? { turnId } : {}),
      ...rest,
    };
    this.#emit(ev);
  }

  // ── CONTENT BLOCK / PROVIDER-RAW / EXT primitives ──────────────────────────

  /**
   * Emit `content.block`. `messageId` may be undefined; turnId is backfilled
   * from #msgTurn or #lastTurn. `opts.transient` passes through to the event.
   */
  contentBlock(
    messageId: string | undefined,
    block: AgBlock,
    opts?: { transient?: boolean },
  ): void {
    const turnId = this.#resolveTurnId(undefined, messageId);
    const ev: ContentBlockEvent = {
      type: "content.block",
      seq: this.#nextSeq(),
      block,
      ...(messageId !== undefined ? { messageId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(opts?.transient !== undefined ? { transient: opts.transient } : {}),
    };
    this.#emit(ev);
  }

  /**
   * Convenience: emit a `content.block` wrapping a `provider-raw` block.
   * Used to pass opaque vendor payloads through without losing the lossless channel.
   */
  providerRaw(messageId: string | undefined, vendor: string, raw: JsonValue): void {
    this.contentBlock(messageId, { type: "provider-raw", vendor, raw });
  }

  /**
   * Emit an open `ext.<vendor>.<key>` event (lossless vendor extension channel).
   * The type field is the only constraint: `ext.` + vendor + `.` + key.
   * The lossless vendor channel never drops payload bytes. Non-object
   * payloads ride under `value`; reserved-envelope collisions relocate under
   * `shadowed` (the envelope stays engine-owned — ratified anti-clobber).
   * Payload's own `value` key wins the top-level slot when no wrapper is
   * needed. The payload's own `shadowed` key is never clobbered by the
   * relocation wrapper: when reserved-envelope collisions force the
   * `shadowed` bag to exist, the payload's own `shadowed` value relocates
   * INTO that bag under the nested key `shadowed` (`shadowed.shadowed`);
   * when no collisions exist, the payload's own `shadowed` stays top-level.
   */
  emitExt(vendor: string, key: string, payload: JsonValue): void {
    // AgExtEvent: an object validated on the `type` regex `^ext\.[^.]+\..+$`
    // with .catchall(JsonValue). Build it as a plain object matching that shape.
    // Guard + assign to a typed local so TS narrows without a cast.
    const objectPayload: Record<string, JsonValue> | undefined =
      payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? payload
        : undefined;
    const safeEntries: Array<[string, JsonValue]> = [];
    const shadowed: Record<string, JsonValue> = {};
    let payloadOwnShadowed: JsonValue | undefined;
    for (const [k, v] of Object.entries(objectPayload ?? {})) {
      if (RESERVED_EXT_KEYS.has(k)) shadowed[k] = v;
      else if (k === "shadowed") payloadOwnShadowed = v;
      else safeEntries.push([k, v]);
    }
    const hasReservedCollisions = Object.keys(shadowed).length > 0;
    if (payloadOwnShadowed !== undefined) {
      if (hasReservedCollisions) shadowed.shadowed = payloadOwnShadowed;
      else safeEntries.push(["shadowed", payloadOwnShadowed]);
    }
    const ev: AgEvent = {
      seq: this.#nextSeq(),
      type: `ext.${vendor}.${key}`,
      ...(objectPayload === undefined ? { value: payload } : {}),
      ...Object.fromEntries(safeEntries),
      ...(hasReservedCollisions ? { shadowed } : {}),
    };
    this.#emitExt(ev);
  }

  /**
   * Emit a complete standalone event the engine has no dedicated lifecycle for
   * (e.g. handoff, state.delta, turn.abort, source, hitl.ask, prompt.blocked,
   * display.required — all members of AgClosedEventType). The engine stamps the
   * monotonic seq; the facet supplies every other field. This is the base
   * primitive the 23 lifecycle methods are sugar over — it guarantees no
   * AgClosedEventType is ever unreachable.
   */
  emit(ev: SeqlessEvent): void {
    // INV-OWNER (SPEC §5.0): every emit path applies the same owner backfill
    // as the sugar primitives — explicit turnId → owning message → last turn.
    const turnId = ev.turnId ?? this.#resolveTurnId(undefined, ev.messageId);
    // seq-reconstruction: TS cannot prove `{...Omit<T,"seq">, seq}` is `T` across
    // a distributed union (spread-over-union limitation). The single assertion
    // below re-attaches the engine-owned field; it is NOT type erasure.
    this.#emit({
      ...ev,
      ...(turnId !== undefined ? { turnId } : {}),
      seq: this.#nextSeq(),
    } as AgClosedEventType);
  }

  /**
   * A restorable snapshot of this assembler's whole state: the seq counter,
   * the turn / message trackers, the turn stack, the cumulative-delta
   * buffers and how many events sit undrained. It exists for a facet's
   * per-native transaction (the no-throw guard ruling, 2026-09-24): take a
   * checkpoint before driving one native, and {@link rollback} to it if
   * driving throws. The discarded partial batch then consumes no seq
   * (INV-SEQ), and no turn, message or block it half-opened survives.
   * Treat the value as opaque.
   *
   * Cost: O(state) per call. The message→turn map and the seen-turn set keep
   * every message and turn of the invoke, so a facet that checkpoints per
   * native pays O(natives × messages) per invoke. Measured 2026-09-24 on
   * vercel-ai (the cost over a constant-size checkpoint, per invoke):
   * 0.006 ms for the largest corpus native (50 parts), 1.6 ms for a synthetic
   * 100-step run (702 parts), 41 ms for 500 steps (3,502 parts). Copy-on-write
   * is the fix if that ever matters.
   */
  checkpoint(): AssemblerCheckpoint {
    return {
      seq: this.#seq,
      seenTurns: new Set(this.#seenTurns),
      openTurns: new Set(this.#openTurns),
      closedTurns: new Set(this.#closedTurns),
      openMessages: new Map([...this.#openMessages].map(([k, v]) => [k, { ...v }])),
      msgTurn: new Map(this.#msgTurn),
      lastTurn: this.#lastTurn,
      turnStack: [...this.#turnStack],
      cumulative: new Map(this.#cumulative),
      unsent: new Set(this.#unsent),
      bufferLength: this.#buffer.length,
    };
  }

  /**
   * Restore a {@link checkpoint}: every event emitted since it is discarded,
   * and the seq counter and trackers return to their state at that moment.
   * The checkpoint stays valid, so it can be rolled back to again.
   */
  rollback(cp: AssemblerCheckpoint): void {
    this.#seq = cp.seq;
    this.#seenTurns = new Set(cp.seenTurns);
    this.#openTurns = new Set(cp.openTurns);
    this.#closedTurns = new Set(cp.closedTurns);
    this.#openMessages = new Map([...cp.openMessages].map(([k, v]) => [k, { ...v }]));
    this.#msgTurn = new Map(cp.msgTurn);
    this.#lastTurn = cp.lastTurn;
    this.#turnStack = [...cp.turnStack];
    this.#cumulative = new Map(cp.cumulative);
    this.#unsent = new Set(cp.unsent);
    this.#buffer = this.#buffer.slice(0, cp.bufferLength);
  }

  /**
   * Drain the buffer and return all buffered events. Clears the buffer.
   */
  drain(): AgEvent[] {
    const out = this.#buffer;
    this.#buffer = [];
    return out;
  }

  /**
   * Flush per INV-FLUSH (SPEC §5.0): (1) synthetic `message.end` for each
   * still-open message in insertion order; (2) `turn.abort{stream-truncated}`
   * for each still-open turn, innermost (latest-opened) first — NEVER a
   * success close; (3) nothing else.
   */
  flush(): AgEvent[] {
    for (const [id] of this.#openMessages) {
      const ev: MessageEndEvent = { type: "message.end", seq: this.#nextSeq(), id };
      this.#emit(ev);
    }
    this.#openMessages.clear();
    for (const turnId of [...this.#openTurns].reverse()) {
      const ev: TurnAbortEvent = {
        type: "turn.abort",
        seq: this.#nextSeq(),
        turnId,
        reason: "stream-truncated",
      };
      this.#emit(ev); // #emit bookkeeping deletes it from #openTurns
    }
    return this.drain();
  }
}
