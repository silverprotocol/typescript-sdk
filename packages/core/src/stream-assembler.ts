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
import { KEPT, Remembered, Shared, type RememberedState } from "./remembered.js";
import { fitsSchema, INVALID_EVENT_CODE, subjectsOf, TOO_LATE_CODE, withFittingExtras } from "./emit-check.js";
import type { AgEvent, AgClosedEventType, AgTrigger, AgUsage, AgRole, AgNoticeSource, AgBlock, AgOpaqueKind, AgProviderMeta, AgCitation, JsonValue } from "./agjson.js";
import { withoutOwnProtoMember } from "./copy-json.js";
import { HOST_INPUT_REPORT } from "./host-names.js";
import { readInputReport } from "./input-report.js";
import { type UnreadNative, unreadNotice } from "./unread.js";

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
  readonly seenTurns: RememberedState<true>;
  readonly openTurns: ReadonlySet<string>;
  readonly closedTurns: RememberedState<true>;
  readonly nestedTurns: ReadonlyMap<string, boolean>;
  readonly closedTopLevel: boolean;
  readonly openMessages: ReadonlyMap<string, { turnId: string }>;
  readonly msgTurn: RememberedState<string>;
  readonly lastTurn: string | undefined;
  readonly cumulative: ReadonlyMap<string, number>;
  readonly endedCumulative: RememberedState<number>;
  readonly callTurn: RememberedState<string>;
  readonly tooLate: boolean;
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
  #seenTurns = new Remembered<true>(KEPT);

  // turnIds currently OPEN (opened, not yet closed) — insertion order (JS Sets
  // iterate in insertion order). Bookkept in the single emit funnel `#emit` so
  // EVERY turn-lifecycle event (sugar primitives + raw `emit()`) keeps it correct.
  // Drives `flush()`'s INV-FLUSH turn.abort closure.
  #openTurns = new Shared(new Set<string>());

  // turnIds whose terminal (turn.done / turn.error / turn.abort, or a nested
  // turn's subagent.done) has been emitted. A closed turn stays closed: a later
  // merging turn.start or subagent.start naming it never puts it back in
  // #openTurns (the reducer's INV-MSG rule: such a start merges fields and does
  // not reopen the turn), so flush() can never emit a second terminal for it.
  #closedTurns = new Remembered<true>(KEPT);

  // Nested turns until their subagent.done, and whether their own terminal has been emitted.
  #nestedTurns = new Shared(new Map<string, boolean>());

  // Whether a top-level turn has been closed.
  #closedTopLevel = false;

  // Insertion-ordered map of open messageId → its owning turnId.
  // Used by flush() to close dangling messages in the order they were opened.
  #openMessages = new Shared(new Map<string, { turnId: string }>());

  // messageId → turnId map (populated in openMessage): used by content/tool events
  // to backfill turnId from the owning message when the event carries no turnId.
  // Mirrors a reference host's StreamAssembler #msgTurn.
  #msgTurn = new Remembered<string>(KEPT);

  // The turn that was last-opened when the last open one closed. It owns what carries neither turnId nor messageId while
  // no turn is open: some frameworks send events after the end of their run.
  #lastTurn: string | undefined = undefined;

  // How long the last full incoming string was, per
  // content stream id. `textDelta`/`reasoningDelta`/`toolArgsDelta` with
  // `{cumulative:true}` slice off the prior to emit only the new suffix.
  // Claude never sends cumulative on Slice 0 — exercised by unit tests only.
  #cumulative = new Shared(new Map<string, number>());

  // The same for streams that have ended. An open one is never forgotten: its next text would come whole again.
  #endedCumulative = new Remembered<number>(KEPT);

  // toolCallId → turnId, for every call until the run ends.
  #callTurn = new Remembered<string>();

  // Set by #resolveTurnId for the event that is emitted next.
  #tooLate = false;

  // What was opened by an event that didn't fit the schema: messages, tool calls
  // and blocks no client has heard of.
  #unsent = new Shared(new Set<string>());

  // Internal buffer that collects emitted events until drain() is called.
  #buffer: AgEvent[] = [];

  // ── Internal helpers ────────────────────────────────────────────────────────

  /** Allocate the next monotonic seq counter value. */
  #nextSeq(): number {
    return this.#seq++;
  }

  /** Emit one closed event into the buffer. False when an `error` event took its place. */
  #emit(given: AgClosedEventType): boolean {
    if (this.#tooLate) {
      // Better left out with a sign than put on another turn.
      this.#tooLate = false;
      const owner = this.#owner();
      this.#buffer.push({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: TOO_LATE_CODE, ...(owner !== undefined ? { turnId: owner } : {}), seq: given.seq });
      return false;
    }
    // §13.7: an emitted event holds no own `__proto__` member at any depth. The
    // copy rebuilds only when a node holds one, and never mutates the caller's
    // values; a class instance rides by reference.
    const ev = this.#buffered(withoutOwnProtoMember(given));
    if (ev === undefined) return false;
    // Turn-lifecycle bookkeeping (INV-TURN / INV-FLUSH). `#emit` is the
    // single funnel every primitive (and the raw `emit()` base primitive) routes
    // through, so this is the one place that can never miss a turn open/close.
    switch (ev.type) {
      case "subagent.start":
        if (this.#closedTurns.get(ev.turnId) === undefined && !this.#nestedTurns.now.has(ev.turnId)) this.#nestedTurns.own.set(ev.turnId, false);
      // falls through
      case "turn.start":
        if (this.#closedTurns.get(ev.turnId) === undefined) this.#openTurns.own.add(ev.turnId);
        break;
      case "turn.done":
      case "turn.error":
      case "turn.abort": {
        const closed = ev.turnId ?? this.#owner();
        if (closed !== undefined) {
          if (this.#nestedTurns.now.has(closed)) this.#nestedTurns.own.set(closed, true);
          else this.#closedTopLevel = true;
          this.#closed(closed);
        }
        break;
      }
      case "subagent.done":
        if (this.#nestedTurns.now.has(ev.turnId)) this.#nestedTurns.own.delete(ev.turnId);
        this.#closed(ev.turnId);
        break;
      case "tool.start":
        if (ev.turnId !== undefined) this.#callTurn.set(ev.toolCallId, ev.turnId);
        break;
      case "text.end":
      case "reasoning.end":
        this.#endStream(ev.id);
        break;
      case "tool.args.assembled":
      case "tool.done":
        this.#endStream(ev.toolCallId);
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
    if (names.some((s) => this.#unsent.now.has(s))) {
      // It goes on with something that was never sent, and would stop a client.
      // The `error` event in the place of the opening is its sign too.
      if (opens !== undefined) this.#leftOut(opens);
      this.#seq = ev.seq;
      return undefined;
    }
    if (fitsSchema(ev)) {
      if (opens !== undefined && this.#unsent.now.has(opens)) this.#unsent.own.delete(opens);
      this.#buffer.push(ev);
      return ev;
    }
    const fit = withFittingExtras(ev);
    if (fit === undefined) {
      if (opens !== undefined) this.#leftOut(opens);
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

  #leftOut(id: string): void {
    const all = this.#unsent.own.add(id);
    const oldest = all.values().next();
    if (all.size > KEPT && oldest.done !== true) all.delete(oldest.value);
  }

  /** Says that something didn't fit, and nothing of what it was. */
  #invalidEvent(ev: AgEvent, seq: number): AgEvent {
    const turnId: unknown = "turnId" in ev ? ev.turnId : undefined;
    return { type: "error", message: NORMALIZER_ERROR_MESSAGE, code: INVALID_EVENT_CODE, ...(typeof turnId === "string" ? { turnId } : {}), seq };
  }

  /**
   * The owner of an event that names none (INV-OWNER): of the turns still open, the one opened last, so a helper's
   * turn before its parent's. A closed turn only while none is open.
   */
  #owner(): string | undefined {
    let last = this.#lastTurn;
    for (const turnId of this.#openTurns.now) last = turnId; // in the order in which they were opened
    return last;
  }

  #closed(turnId: string): void {
    if (this.#openTurns.now.has(turnId)) {
      if (this.#openTurns.now.size === 1) this.#lastTurn = turnId;
      this.#openTurns.own.delete(turnId);
    }
    this.#closedTurns.set(turnId, true);
  }

  #sawTurn(turnId: string): void {
    this.#seenTurns.set(turnId, true);
  }

  /** What is open is never forgotten, however long ago it was opened. */
  #isSeen(turnId: string): boolean {
    return this.#seenTurns.get(turnId) !== undefined || this.#openTurns.now.has(turnId) || turnId === this.#lastTurn;
  }

  /** Ensure a turn.start has been emitted for `turnId`. If not seen, synthesize one. */
  #ensureTurn(turnId: string, threadId: string, opts?: { trigger?: AgTrigger }): void {
    if (this.#isSeen(turnId)) return;
    this.#sawTurn(turnId);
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
   * turnId (#msgTurn) → the turn opened last of those still open (#owner).
   */
  #resolveTurnId(explicitTurnId: string | undefined, messageId: string | undefined, resultOf?: string): string | undefined {
    if (explicitTurnId !== undefined) return explicitTurnId;
    if (messageId !== undefined) {
      const fromMsg = this.#msgTurn.get(messageId) ?? this.#openMessages.now.get(messageId)?.turnId;
      if (fromMsg !== undefined) return fromMsg;
      if (this.#msgTurn.forgot) { // from then on "unknown" can mean "too old"
        // A tool result mostly names a new message of its own. There the call says which turn it is.
        const fromCall = resultOf === undefined ? undefined : this.#callTurn.get(resultOf);
        if (fromCall === undefined) this.#tooLate = true;
        return fromCall;
      }
    }
    return this.#owner();
  }

  #endStream(id: string): void {
    const length = this.#cumulative.now.get(id);
    if (length === undefined) return;
    if (this.#cumulative.now.has(id)) this.#cumulative.own.delete(id);
    this.#endedCumulative.set(id, length);
  }

  /**
   * Apply de-cumulation for a content delta with `cumulative:true`.
   * Slices off `prior.length` from the incoming string and updates the buffer.
   * When cumulative is absent/false, returns the delta verbatim.
   */
  #deCumulate(id: string, incoming: string, cumulative: boolean | undefined): string {
    if (!cumulative) return incoming;
    const delta = incoming.slice(this.#cumulative.now.get(id) ?? this.#endedCumulative.get(id) ?? 0);
    this.#cumulative.own.set(id, incoming.length);
    return delta;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Explicitly open a turn. Emits `turn.start` and seeds `#seenTurns` so a
   * following `openMessage` does NOT synthesize a duplicate.
   * Delegates to `#ensureTurn` so the synthesis path lives in one place.
   */
  openTurn(turnId: string, threadId: string, opts?: { trigger?: AgTrigger }): void {
    if (this.#isSeen(turnId) && opts?.trigger !== undefined) {
      // A trigger for a turn already introduced is not dropped: a later
      // turn.start naming a seen turn merges its fields (INV-TURN), so the
      // trigger reaches the turn record. A closed turn stays closed (#emit).
      const ev: TurnStartEvent = { type: "turn.start", seq: this.#nextSeq(), turnId, threadId, trigger: opts.trigger };
      this.#emit(ev);
    } else {
      this.#ensureTurn(turnId, threadId, opts);
    }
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
   * Records turnId in #msgTurn for downstream backfill.
   */
  openMessage(fields: OpenMessageFields): void {
    const { id, turnId, threadId, ...rest } = fields;
    // I1: synthesize turn.start if this turn hasn't been opened yet.
    this.#ensureTurn(turnId, threadId);
    // For content/tool backfill.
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
    if (this.#emit(ev)) this.#openMessages.own.set(id, { turnId });
  }

  /** Close a message stream. */
  closeMessage(id: string, usage?: AgUsage): void {
    if (this.#openMessages.now.has(id)) this.#openMessages.own.delete(id);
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
   * `links.toolCallId` is the tool call that started the nested turn.
   */
  subagentStart(turnId: string, parentTurnId: string, links: { toolCallId?: string; agentName?: string; agentId?: string } = {}): void {
    this.#sawTurn(turnId);
    const ev: SubagentStartEvent = {
      type: "subagent.start",
      seq: this.#nextSeq(),
      turnId,
      parentTurnId,
      ...(links.toolCallId !== undefined ? { toolCallId: links.toolCallId } : {}),
      ...(links.agentId !== undefined ? { agentId: links.agentId } : {}),
      ...(links.agentName !== undefined ? { agentName: links.agentName } : {}),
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
   * turnId is backfilled from the owning message (via fields.messageId) or #owner().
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
   * fields.messageId → #msgTurn → #owner().
   */
  toolDone(fields: ToolDoneFields): void {
    const { turnId: explicitTurnId, ...rest } = fields;
    const turnId = this.#resolveTurnId(explicitTurnId, fields.messageId, fields.toolCallId);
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
   * from #msgTurn or #owner(). `opts.transient` passes through to the event.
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
    // as the sugar primitives — explicit turnId → owning message → the last opened of the open turns.
    // A report about work has no owning turn, and carries none.
    if (ev.type === "input.update" || ev.type === "tool.late.result") {
      const { turnId: _none, ...report } = ev;
      this.#emit({ ...report, seq: this.#nextSeq() } as AgClosedEventType);
      return;
    }
    const turnId = ev.turnId ?? this.#resolveTurnId(undefined, ev.messageId, ev.type === "tool.done" ? ev.toolCallId : undefined);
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
   * Reads a native that may be a {@link HOST_INPUT_REPORT}, and says whether it is one: then nothing else in the package reads
   * it. The report goes out as one `input.update`, or is refused with one `ext.<vendor>.unparsed` notice that holds nothing of
   * it. Nothing is kept for later.
   *
   * It has its place where a top-level turn has been closed and none is open. The assembler knows that by itself, but for
   * one thing: a question can have a turn of its own that belongs to no run. For a report that can be read,
   * `closeQuestion` is called when a top-level turn is open. Close it there if it is such a turn, as at the
   * next native that doesn't belong to it, and do nothing if a run has it, also when a question opened it.
   *
   * `ended`: the package has ended its stream early, and the report leaves nothing.
   */
  inputReport(native: unknown, { vendor, threadId, closeQuestion, ended = false }: { vendor: string; threadId: string; closeQuestion: () => void; ended?: boolean }): boolean {
    const report = readInputReport(native);
    if (report === undefined) return false;
    if (ended) return true;
    const sign = (what: UnreadNative): void => this.emitExt(vendor, "unparsed", { ...unreadNotice(what, { carryOriginal: false, carryErrorText: false }) } as JsonValue);
    if (report === "malformed") {
      sign({ unit: "event", reason: "malformed", name: HOST_INPUT_REPORT });
      return true;
    }
    // A report that is refused changes nothing, so what a question can't change comes first.
    const isOwed = [...this.#nestedTurns.now.values()].includes(true);
    if (!isOwed && this.#hasOpenTopLevel()) closeQuestion();
    if (isOwed || this.#hasOpenTopLevel() || !this.#closedTopLevel) {
      sign({ unit: "event", reason: "unplaced", name: HOST_INPUT_REPORT });
      return true;
    }
    this.emit({ type: "input.update", threadId, inputs: report.inputs });
    if (report.unknown !== undefined) sign({ unit: "member", reason: "unknown", name: report.unknown.name });
    return true;
  }

  #hasOpenTopLevel(): boolean {
    for (const turnId of this.#openTurns.now) if (!this.#nestedTurns.now.has(turnId)) return true;
    return false;
  }

  /**
   * A restorable snapshot of this assembler's whole state: the seq counter,
   * the turn / message trackers, the cumulative-delta
   * buffers and how many events sit undrained. It exists for a facet's
   * per-native transaction (the no-throw guard ruling, 2026-09-24): take a
   * checkpoint before driving one native, and {@link rollback} to it if
   * driving throws. The discarded partial batch then consumes no seq
   * (INV-SEQ), and no turn, message or block it half-opened survives.
   * Treat the value as opaque.
   *
   * Cost: nothing is copied here. The first change of a list after a
   * checkpoint copies that list, so a native that opens or closes nothing costs
   * the same in a long run as in a short one.
   */
  checkpoint(): AssemblerCheckpoint {
    return {
      seq: this.#seq,
      seenTurns: this.#seenTurns.share(),
      openTurns: this.#openTurns.share(),
      closedTurns: this.#closedTurns.share(),
      nestedTurns: this.#nestedTurns.share(),
      closedTopLevel: this.#closedTopLevel,
      openMessages: this.#openMessages.share(),
      msgTurn: this.#msgTurn.share(),
      lastTurn: this.#lastTurn,
      cumulative: this.#cumulative.share(),
      endedCumulative: this.#endedCumulative.share(),
      callTurn: this.#callTurn.share(),
      tooLate: this.#tooLate,
      unsent: this.#unsent.share(),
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
    this.#seenTurns = new Remembered(KEPT, cp.seenTurns);
    this.#openTurns = new Shared(cp.openTurns as Set<string>, true);
    this.#closedTurns = new Remembered(KEPT, cp.closedTurns);
    this.#nestedTurns = new Shared(cp.nestedTurns as Map<string, boolean>, true);
    this.#closedTopLevel = cp.closedTopLevel;
    this.#openMessages = new Shared(cp.openMessages as Map<string, { turnId: string }>, true);
    this.#msgTurn = new Remembered(KEPT, cp.msgTurn);
    this.#lastTurn = cp.lastTurn;
    this.#cumulative = new Shared(cp.cumulative as Map<string, number>, true);
    this.#endedCumulative = new Remembered(KEPT, cp.endedCumulative);
    this.#callTurn = new Remembered(undefined, cp.callTurn);
    this.#tooLate = cp.tooLate;
    this.#unsent = new Shared(cp.unsent as Set<string>, true);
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
    for (const [id] of this.#openMessages.now) {
      const ev: MessageEndEvent = { type: "message.end", seq: this.#nextSeq(), id };
      this.#emit(ev);
    }
    this.#openMessages.own.clear();
    for (const turnId of [...this.#openTurns.now].reverse()) {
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
