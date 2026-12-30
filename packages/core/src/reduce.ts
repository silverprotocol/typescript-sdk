import { UnsupportedOptionError } from "./failure.js";
import { type AgOmission, type Folded, omittedFrom, Omissions, unreadSnapshot } from "./omitted.js";
import type { AgRecordReport } from "./record.js";
import type {
  AgEvent,
  AgClosedEventType,
  AgInputRecord,
  AgLateResult,
  AgReduceResult,
  AgMessage,
  AgBlock,
  AgArtifact,
  AgMemoryRecord,
  AgTurnRecord,
  AgProviderMeta,
  AgHandoffRecord,
  AgDisplayRequired,
  JsonValue,
} from "./agjson.js";
import { REMOVE_ALL } from "./agjson.js";
import { applyPatch } from "./json-patch.js";
import { cloneValue } from "./clone.js";
import { deleteOwnProtoMember, withoutOwnProtoMember } from "./copy-json.js";
import { exceedsDepth, scanDepth } from "./depth.js";
import { AG_EVENT_MAX_DEPTH } from "./wire.js";

// ─────────────────────────────────────────────────────────────────────────────
// Reducer — the normative event→state fold (spec §5).
//
// R0 scaffold: all scratch initialized; push() = switch with default no-op;
// result() materializes via cloneValue (aliasing-safe; clone.ts, never the global structuredClone).
//
// R1: lifecycle handlers (turn.start / message.start / message.end /
//     subagent.start / subagent.done / step.start / step.done) +
//     (turnId, candidateIndex) partition helper.
//
// R2: text + reasoning blocks (APPEND deltas, REPLACE opaque, seeded required
//     fields, byte-order via #blockPos).
// R4: content.block (APPEND/REPLACE-in-place by id; transient SKIP) +
//     message.metadata (REPLACE-by-key shallow merge).
// ─────────────────────────────────────────────────────────────────────────────

// ── providerMetadata merge helpers ────────────────────────────────────────────

/**
 * Merge `incoming` providerMetadata into `existing` (REPLACE-by-key).
 * Returns the merged record, or `incoming` if `existing` is undefined.
 * Returns `undefined` if both are undefined.
 */
function mergeProviderMeta(
  existing: AgProviderMeta | undefined,
  incoming: AgProviderMeta | undefined,
): AgProviderMeta | undefined {
  if (incoming === undefined) return existing;
  if (existing === undefined) return incoming;
  return { ...existing, ...incoming } as AgProviderMeta;
}

/**
 * Merge `incoming` into a block's providerMetadata, assigning only a defined
 * result. A bare `block.providerMetadata = mergeProviderMeta(...)` left an
 * explicit `providerMetadata: undefined` key on blocks that never had any:
 * invisible in JSON, but visible to `in` / `toHaveProperty` / Object.keys
 * consumers (found 2026-09-23).
 */
function setProviderMeta(block: { providerMetadata?: AgProviderMeta }, incoming: AgProviderMeta | undefined): void {
  const merged = mergeProviderMeta(block.providerMetadata, incoming);
  if (merged !== undefined) block.providerMetadata = merged;
}


/**
 * Snapshot-fold one optional result field (draft.4 §5 tool.done): the later
 * event's value, or no key at all when the later event omits it.
 */
function replaceOrClear<B extends object, K extends keyof B>(block: B, key: K, value: B[K] | undefined): void {
  if (value === undefined) delete block[key];
  else block[key] = value;
}


/**
 * Build the partition key for the open-message map.
 *
 * Spec §5: the partition key is `(turnId, candidateIndex)` — absent
 * `candidateIndex` defaults to 0 (back-compat anchor).
 *
 * R2/R3/R4 reuse this helper via `openMessage()`.
 *
 * @param turnId        The owning turn's id.
 * @param candidateIndex The candidate index (absent → 0).
 */
function partKey(turnId: string, candidateIndex: number): string {
  return `${turnId} ${candidateIndex}`;
}

/**
 * Narrow `AgEvent` to `AgClosedEventType` by ruling out the open `AgExtEvent`
 * arm (whose `type` always matches `/^ext\.[^.]+\..+$/`).
 *
 * `AgExtEvent` uses `.catchall(JsonValue)`, which adds an index signature that
 * widens every field access on the `AgEvent` union. This type guard excludes the
 * ext arm so the switch inside `push()` sees the properly-narrowed closed-event
 * type and avoids spurious `string | JsonValue` field types.
 */
function isClosedEvent(ev: AgEvent): ev is AgClosedEventType {
  return !ev.type.startsWith("ext.");
}

/**
 * Implementation bound on held landings (not normative). No
 * reference producer emits a record event before its turn's opener, so a
 * conformant stream holds nothing; the bound only stops a hostile or broken
 * stream from growing state result() never shows. Past either cap the landing
 * is not held and the fold parks (needsResync): the loud degradation.
 */
const HELD_TURNS_CAP = 64;
const HELD_LANDINGS_CAP = 1024;

/** What a nested turn's record keeps of its `subagent.start`: each link from the first one that has it (INV-TURN). */
function linkNested(record: AgTurnRecord, ev: Pick<AgTurnRecord, "parentTurnId" | "toolCallId" | "agentId" | "agentName">): void {
  for (const link of ["parentTurnId", "toolCallId", "agentId", "agentName"] as const) {
    if (record[link] === undefined && ev[link] !== undefined) record[link] = ev[link];
  }
}

/**
 * The deepest node of a state or memory value a patch may leave, counted from
 * the value's root: the depth at which a state.snapshot's `snapshot` or a
 * memory.write's `value` sits below its event root is 1.
 */
const STORED_VALUE_MAX_DEPTH = AG_EVENT_MAX_DEPTH - 1;

/**
 * A question that a run asks while it goes on, as {@link Reducer.liveAsks}
 * gives it: what its `hitl.ask` says, and its turn.
 *
 * @beta
 */
export type AgLiveAsk = Omit<Extract<AgEvent, { type: "hitl.ask" }>, "type" | "seq" | "turnId"> & { turnId: string };

export class Reducer {
  #liveAsks = new Map<string, AgLiveAsk>();
  /** For such a question, the inputs whose newest report since then leaves it out. A turn can serve several inputs, and a report
   *  on one of them says nothing of the other's questions. */
  #unnamedBy = new Map<string, Set<string>>();
  /** What `input.update` reported, by `inputId`. */
  #inputs = new Map<string, AgInputRecord>();
  #lateResults = new Map<string, AgLateResult>();

  // ── keyed accumulators ──────────────────────────────────────────────────────
  // Messages, keyed by message id (insertion-ordered).
  #messages: Map<string, AgMessage> = new Map();
  // Turn records, keyed by turnId.
  #turns: Map<string, AgTurnRecord> = new Map();
  // Artifacts, keyed by artifactId.
  #artifacts: Map<string, AgArtifact> = new Map();
  // Memory records, keyed by `${scope}${key ?? ""}`.
  #memory: Map<string, AgMemoryRecord> = new Map();
  // Shared-state working copy (opaque; §11.1).
  #state: JsonValue | undefined = undefined;

  // ── open-message tracking ──────────────────────────────────────────────────
  // Partition key `${turnId} ${candidateIndex}` → open message id.
  #openMsg: Map<string, string> = new Map();
  // The messages that a start event may name: opened by a message.start, or the target again after a message.remove, and
  // not yet ended, removed or carried by a snapshot since. Whether their turn is closed is asked apart (#isClosedTurn).
  #open: Set<string> = new Set();
  // Message ids sealed by message.end.
  #sealed: Set<string> = new Set();
  // turnIds legitimately opened via turn.start / subagent.start (or restored
  // by a messages.snapshot's turns?). Distinguishes "a real turn genuinely
  // exists" from a turn the fold only knows by name, so the tool.done adoption
  // CREATE path degrades loudly (resync) instead of creating a message for a
  // turn that was never opened.
  #openedTurns: Set<string> = new Set();
  // draft.4 §5.0 INV-OWNER: every
  // turnId the fold has seen opened — by turn.start, by subagent.start, or by a
  // folded messages.snapshot (its `turns`, or a message's turnId) — mapped to
  // the threadId it was opened on (undefined when the opener named none). A
  // snapshot that carries `turns` resets it (see the messages.snapshot arm).
  // Only a terminal for one of these folds onto a turn record, and a record it
  // has to create takes that thread, never the turnId. Kept apart from
  // #openedTurns (tool.done adoption) and never rebuilt from #turns, whose
  // records non-terminal arms may have minted as stubs.
  #seenOpened: Map<string, string | undefined> = new Map();
  // §5 `subagent.start` row (rc.1): the fold's root thread — the first threadId a
  // folded turn.start, message.start, artifact.start or messages.snapshot carried.
  // A nested turn whose parent's thread is not known takes it.
  #rootThread: string | undefined;
  // Nested turns a `subagent.start` opened while neither the parent's thread nor
  // the root thread was known: turnId → parentTurnId. Each one's record is held in
  // #held (result() omits it) until one of the two becomes known (#releaseHeldNested).
  #heldNested: Map<string, string> = new Map();
  // draft.5 §5.0 INV-OWNER (a held record lands on its own turn's thread): the landings of
  // the six record events (source, handoff, prompt.blocked, guardrail.result,
  // display.required, agent.capabilities) for a turn whose thread the fold does
  // not know yet. Each is a turn record result() never shows; it moves into
  // #turns on the turn's thread once a turn.start, subagent.start, message.start
  // or messages.snapshot makes that thread known (#adoptHeld). `landings` counts
  // the record events held on it other than display.required, `dr` the
  // display.required ones, each against its own implementation bound below: a
  // display.required is never discarded, so it survives a turns-carrying
  // snapshot, and counting it apart keeps it from filling the bound the other
  // five landings recover through that snapshot.
  #held: Map<string, { record: AgTurnRecord; landings: number; dr: number }> = new Map();
  #heldLandings = 0;
  #heldDrLandings = 0;
  // draft.5 §5.0 INV-MSG (the paused refresh): closed turns a turn.start has
  // named since their last terminal folded. Only such a turn, closed paused,
  // takes a turn.done{paused}; every terminal that folds removes its id. A
  // messages.snapshot folds no terminal, so the set survives it (a refresh
  // split by a reconnect still folds); whether the turn is closed paused is
  // read from the records the snapshot leaves.
  #restartedSinceClose: Set<string> = new Set();
  // block/tool-call id → position in its owning message's content[], for REPLACE.
  #blockPos: Map<string, { messageId: string; index: number }> = new Map();

  // ── streaming scratch ──────────────────────────────────────────────────────
  // toolCallId → raw partial-JSON scratch.
  #toolArgs: Map<string, string> = new Map();

  // ── gap detection ──────────────────────────────────────────────────────────
  #lastSeq: number = -1;
  /** The two parts of the resync condition (INV-SEQ). `#resync`, the message part: only a `messages.snapshot` clears it,
   *  and until then nothing else folds. `#stateWaits`, the state part: only a `state.snapshot` clears it, and until then
   *  no `state.delta` is applied. */
  #resync: boolean = false;
  #stateWaits: boolean = false;
  /** Where the fold lacks something. It parks nothing. */
  #omissions = new Omissions();
  /** What the current event did, for `#omissions`; undefined where it was not folded. */
  #did: Folded | undefined;

  // ── INV-BLOCK (invoke-scoped) ─────────────────────────────────────────
  // Block ids created in the current invoke, and toolCallIds whose FINAL
  // (more-less) tool.done already landed. Both reset at the seq-0 restart, so a
  // new invoke may reuse per-invoke ids.
  #invokeBlockIds: Set<string> = new Set();
  #finalToolDone: Set<string> = new Set();

  /**
   * Feed a single normalized AgEvent into the fold.
   * R1: lifecycle handlers (turn/message/subagent/step).
   * R2: text + reasoning blocks (APPEND deltas, REPLACE opaque).
   * R3–R10 fill remaining content types.
   *
   * `omitted` is what the reader left out of this event. It is known for an
   * event that {@link ingestAgEvent} returned; give it for one that came from
   * another process. So is `unread`, the kind of snapshot that the reader
   * could not read and that this event stands in for ({@link unreadSnapshot}).
   *
   * `unread` is beta. It is your word about your own reader, and the fold takes
   * it for any event: it then waits for another such snapshot. `null` is as if
   * there was none. For any other value it throws an
   * {@link UnsupportedOptionError}, because a client that passes over a
   * misspelt one would wait for nothing.
   */
  push(ev: AgEvent, omitted: readonly AgRecordReport[] = omittedFrom(ev), unread: "messages.snapshot" | "state.snapshot" | null | undefined = unreadSnapshot(ev)): void {
    if (unread != null && unread !== "messages.snapshot" && unread !== "state.snapshot") throw new UnsupportedOptionError("unread", '"messages.snapshot", "state.snapshot" or nothing');
    if (omitted.length === 0 && this.#omissions.size === 0) return this.#push(ev, unread);
    const errors = this.#resync;
    this.#did = undefined;
    this.#push(ev, unread);
    if (this.#did !== undefined && (errors || !this.#resync)) this.#omissions.after(ev, omitted, this.#did);
  }

  /** A change of the shared state that is not applied: the copy is no longer current, unless the change would have left
   *  it as it is. An empty object makes a copy where there is none. */
  #discardDelta(patch: unknown): void {
    const isObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
    if (Array.isArray(patch) ? patch.length > 0 : isObject(patch) && !(Object.keys(patch).length === 0 && isObject(this.#state))) this.#stateWaits = true;
  }

  #push(ev: AgEvent, unread: "messages.snapshot" | "state.snapshot" | null | undefined): void {
    // One pass before anything reads the event: whether a node sits deeper
    // than AG_EVENT_MAX_DEPTH, and whether an own `__proto__` member is held
    // (the delete walk below runs only on an event that holds one). A
    // too-deep event occupies its seq slot like any other and is folded no
    // further: copying it, or patching the state with it, would overflow the
    // stack. A consuming ingest never yields one; it stubs such a frame.
    const scan = scanDepth(ev, AG_EVENT_MAX_DEPTH);

    // ── Seq-gap detection (R9) ────────────────────────────────────────────────
    // Seq accounting is UNIVERSAL (INV-SEQ: "gap-free ordinal" over the whole
    // per-invoke stream) — EVERY well-formed event with a numeric seq advances
    // the gap check, INCLUDING events the reducer does not fold (ext.* and
    // other live-only events). This must run BEFORE the isClosedEvent skip
    // below: an ext/live-only event between two closed events still occupies a
    // seq slot, so skipping it here would let the NEXT closed event look like
    // a forward gap that never happened (found in review — the false-park
    // this fixes voided every fold with an ext emission between closed events).
    // After the first event (#lastSeq >= 0), a forward gap sets the message part
    // — including when an ext/live-only event is the one revealing the gap — and
    // so does a repeated or backward seq ABOVE 0: only seq 0 (a new invoke's
    // restart) may go backward, so a re-delivery can never fold twice. Nobody can
    // tell what was in the gap, so a fold that holds shared state doubts that too.
    const repeats = this.#lastSeq >= 0 && ev.seq > 0 && ev.seq <= this.#lastSeq;
    if (repeats || (this.#lastSeq >= 0 && ev.seq > this.#lastSeq + 1)) {
      this.#resync = true;
      if (this.#state !== undefined) this.#stateWaits = true;
    }

    // A snapshot that could not be read, by the reader's own word, or that is too deep to fold: only another one ends
    // the wait for it. It takes its number also while the fold waits, else the next good one would look like a gap.
    const isSnapshot = ev.type === "messages.snapshot" || ev.type === "state.snapshot";
    const lost = unread ?? (isSnapshot && scan.tooDeep ? ev.type : undefined);
    if (lost === "messages.snapshot") this.#resync = true;
    if (lost === "state.snapshot" || (ev.type === "state.snapshot" && repeats)) this.#stateWaits = true;

    // ── Park-gate (R9) ───────────────────────────────────────────────────────
    // What the fold does follows from which parts are set, whatever set them. While the message part is set, it takes
    // only the two snapshots; each clears its own part in its handler. While the state part alone is set, everything
    // folds but a state.delta, which keeps its number.
    if (repeats) {
      if (ev.type === "state.delta") this.#discardDelta(ev.patch);
      return;
    }
    if (this.#resync && !isSnapshot && lost === undefined) {
      if (ev.type === "state.delta") this.#discardDelta(ev.patch);
      return; // it does not advance #lastSeq
    }

    // Update #lastSeq for every processed event (including snapshots and
    // non-folding ext/live-only events — seq accounting is universal, see above).
    this.#lastSeq = ev.seq;
    // A seq-0 restart opens a new invoke: the invoke-scoped INV-BLOCK sets reset.
    if (ev.seq === 0) {
      this.#invokeBlockIds.clear();
      this.#finalToolDone.clear();
    }
    if (scan.tooDeep || lost !== undefined) return;

    // Store-time isolation: the handlers below keep references into the event
    // (a block, a providerMetadata or _meta bag, a tool result, an outcome, a
    // state snapshot, a patch value, a memory value), so the fold works on its
    // own copy. A host that reuses or mutates its event object after push() can
    // never move the fold; result() clones on the way out, this on the way in.
    // It runs before the ext guard below, which then narrows the copy. An event
    // cloneValue cannot copy (a function-valued field) folds as pushed, as it
    // always did, rather than throwing out of push(). A Date, Map, Set or other
    // typed built-in (no AgJSON value holds one) is carried by reference.
    //
    // §13.7: the fold omits an own `__proto__` member at every depth of every
    // event it folds. On the clone the walk deletes in place, when the scan
    // above found one; an event that cannot be cloned gets a rebuilt copy, so
    // the host's object is never mutated. Neither walk throws out of push().
    try {
      ev = cloneValue(ev);
      if (scan.hasOwnProto) deleteOwnProtoMember(ev);
    } catch {
      // not cloneable: fold the event as pushed, less the member
      try {
        ev = withoutOwnProtoMember(ev);
      } catch {
        // a host getter that throws: fold the event as pushed
      }
    }

    // Ext events (`ext.<vendor>.<key>`) are live-only / non-folding (§4/§12).
    // Rule them out HERE — after seq accounting above, so an ext event still
    // advances the gap check/#lastSeq — so the switch below sees the narrowed
    // AgClosedEventType and avoids the AgExtEvent.catchall(JsonValue)
    // index-signature field widening.
    if (!isClosedEvent(ev)) return;
    this.#did = {};

    switch (ev.type) {
      // ── TURN lifecycle ─────────────────────────────────────────────────────
      case "turn.start": {
        // draft.5 INV-MSG: a turn.start naming a closed turn opens its paused refresh.
        if (this.#isClosedTurn(ev.turnId)) this.#restartedSinceClose.add(ev.turnId);
        const firstStart = !this.#seenOpened.has(ev.turnId);
        // A turn.start always counts as a legitimately opened turn.
        this.#openedTurns.add(ev.turnId);
        this.#seenOpened.set(ev.turnId, ev.threadId);
        // Idempotent: if the turn already exists, merge defined fields only. A
        // record held for this turn is adopted onto this thread first.
        const existing = this.#turns.get(ev.turnId) ?? this.#adoptHeld(ev.turnId, ev.threadId);
        if (existing === undefined) {
          this.#turns.set(ev.turnId, {
            turnId: ev.turnId,
            threadId: ev.threadId,
            ...(ev.trigger !== undefined ? { trigger: ev.trigger } : {}),
            ...(ev.inputIds !== undefined ? { inputIds: ev.inputIds } : {}),
          });
        } else {
          // Merge (INV-TURN) — a turn.start gives the thread; other fields only
          // overwrite with defined values (idempotent re-delivery).
          existing.threadId = ev.threadId;
          // What a turn was opened for does not change: the first turn.start that says it counts.
          if (existing.inputIds === undefined && ev.inputIds !== undefined) existing.inputIds = ev.inputIds;
          if (ev.trigger !== undefined) {
            existing.trigger = ev.trigger;
          }
        }
        this.#rootThread ??= ev.threadId;
        this.#releaseHeldNested();
        break;
      }

      // ── MESSAGE lifecycle ──────────────────────────────────────────────────
      case "message.start": {
        // INV-MSG (rc.1): a message.start naming an id the fold already holds as a
        // message — open or sealed, carried by a folded messages.snapshot, or
        // adopted by a tool.done — parks and the fold is unchanged. The message
        // set is fold-wide, so a later invoke reusing a held id parks too; a
        // folded message.remove, or a snapshot that omits the id, releases it.
        // Checked before any write below, so a parked repeat registers nothing.
        if (this.#messages.has(ev.id)) { this.#resync = true; break; }
        // INV-MSG: a message.start for a turn that already closed parks.
        if (this.#isClosedTurn(this.#resolveTurnId(ev.turnId) ?? ev.turnId)) { this.#resync = true; break; }
        // draft.5 INV-OWNER: a live message.start makes its turn's thread
        // known and joins the seen-opened set (§5.0 INV-OWNER) (a turn.start's thread wins; else
        // the first one folded), and a record held for the turn is adopted onto it.
        if (this.#seenOpened.get(ev.turnId) === undefined) this.#seenOpened.set(ev.turnId, ev.threadId);
        const knownThread = this.#seenOpened.get(ev.turnId);
        if (knownThread !== undefined) this.#adoptHeld(ev.turnId, knownThread);
        // §5.0 INV-OWNER: a message is never created on a thread that is not its
        // turn's known thread, so a message.start naming another thread for a turn
        // whose thread is known creates the message on the turn's thread.
        const msg: AgMessage = {
          id: ev.id,
          role: ev.role,
          content: [],
          turnId: ev.turnId,
          threadId: knownThread ?? ev.threadId,
          ...(ev.candidateIndex !== undefined ? { candidateIndex: ev.candidateIndex } : {}),
          ...(ev.agentId !== undefined ? { agentId: ev.agentId } : {}),
          ...(ev.agentName !== undefined ? { agentName: ev.agentName } : {}),
          ...(ev.agentRole !== undefined ? { agentRole: ev.agentRole } : {}),
          ...(ev.noticeSource !== undefined ? { noticeSource: ev.noticeSource } : {}),
          ...(ev.model !== undefined ? { model: ev.model } : {}),
          ...(ev.extensions !== undefined ? { extensions: ev.extensions } : {}),
        };
        this.#messages.set(ev.id, msg);
        // Register partition pointer: (turnId, candidateIndex ?? 0) → message id.
        this.#openMsg.set(partKey(ev.turnId, ev.candidateIndex ?? 0), ev.id);
        this.#open.add(ev.id);
        this.#rootThread ??= ev.threadId;
        this.#releaseHeldNested();
        break;
      }

      case "message.end": {
        this.#sealed.add(ev.id);
        this.#open.delete(ev.id);
        // INV-MSG: sealing removes the open-message pointer so a post-seal
        // block-creating event degrades loudly (resync), never a silent attach.
        for (const [pk, msgId] of this.#openMsg) {
          if (msgId === ev.id) this.#openMsg.delete(pk);
        }
        if (ev.usage !== undefined) {
          const msg = this.#messages.get(ev.id);
          if (msg !== undefined) {
            msg.usage = ev.usage;
          }
        }
        break;
      }

      // ── SUBAGENT lifecycle ─────────────────────────────────────────────────
      case "subagent.start": {
        // A subagent.start always counts as a legitimately
        // opened turn, even on the idempotent-duplicate early return below.
        this.#openedTurns.add(ev.turnId);
        // Idempotent: a second open of a turn the fold already holds never duplicates it (§5 turn-open idempotency):
        // the record takes each link that it doesn't have yet, and a known thread stays.
        const existingNested = this.#turns.get(ev.turnId);
        if (existingNested !== undefined) {
          linkNested(existingNested, ev);
          this.#seenOpened.set(ev.turnId, existingNested.threadId);
          break;
        }
        // §5 `subagent.start` row (rc.1): the nested turn's thread is the parent
        // turn's thread when that thread is known (INV-OWNER), else the fold's root
        // thread; until one of the two is known the record is held, result() omits
        // it, and the first that becomes known gives its thread (#releaseHeldNested).
        const threadId = this.#threadOfTurn(ev.parentTurnId) ?? this.#rootThread;
        if (threadId === undefined) {
          if (!this.#heldNested.has(ev.turnId) && this.#heldNested.size >= HELD_TURNS_CAP) {
            this.#resync = true; // degrade loudly past the implementation bound
            break;
          }
          let held = this.#held.get(ev.turnId);
          if (held === undefined) {
            held = { record: { turnId: ev.turnId, threadId: "" }, landings: 0, dr: 0 };
            this.#held.set(ev.turnId, held);
          }
          linkNested(held.record, ev);
          this.#heldNested.set(ev.turnId, held.record.parentTurnId ?? ev.parentTurnId);
          // Seen opened, its thread not known yet: a terminal for it lands on the held record.
          this.#seenOpened.set(ev.turnId, undefined);
          break;
        }
        // A record held for this nested turn takes the thread and the
        // parentTurnId here; otherwise a new record opens.
        let record = this.#adoptHeld(ev.turnId, threadId, ev.parentTurnId);
        if (record === undefined) {
          record = { turnId: ev.turnId, parentTurnId: ev.parentTurnId, threadId };
          this.#turns.set(ev.turnId, record);
        }
        linkNested(record, ev);
        this.#seenOpened.set(ev.turnId, threadId);
        this.#releaseHeldNested();
        break;
      }

      case "subagent.done": {
        // No AgReduceResult landing for subagent.done beyond what's already recorded.
        break;
      }

      // ── STEP lifecycle — structural scratch only, NO AgReduceResult landing ──
      case "step.start": {
        // Live-only structural marker (spec §5 step rows): steps have no
        // AgReduceResult container — no-op on the output tree.
        break;
      }

      case "step.done": {
        // Live-only structural marker (spec §5 step rows): step.done.usage has
        // no fold target; turn.done.usage is the authoritative turn accounting.
        break;
      }

      // ── TEXT blocks ───────────────────────────────────────────────────────────
      case "text.start": {
        if (this.#dupBlock(ev.id)) break; // INV-BLOCK
        const msg = this.#targetOf(ev);
        if (msg === undefined) { this.#resync = true; break; }
        const block: AgBlock = {
          type: "text",
          text: "", // REQUIRED field — mid-stream result() before any delta must parse
          ...(ev.phase !== undefined ? { phase: ev.phase } : {}), // draft.4 open-string label
          ...(ev.providerMetadata !== undefined ? { providerMetadata: ev.providerMetadata } : {}),
          ...(ev._meta !== undefined ? { _meta: ev._meta } : {}),
        };
        const index = msg.content.length;
        msg.content.push(block);
        this.#blockPos.set(ev.id, { messageId: msg.id, index });
        break;
      }

      case "text.delta": {
        const pos = this.#blockPos.get(ev.id);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745): a straggler delta into a sealed message, or into
        // any message of a closed turn, parks.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG delta guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "text") break;
        block.text += ev.delta;
        setProviderMeta(block, ev.providerMetadata);
        break;
      }

      case "text.end": {
        const pos = this.#blockPos.get(ev.id);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745, draft.4): a block-finalizing event into a sealed
        // message, or into any message of a closed turn, parks like a delta.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG finalizer guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "text") break;
        // draft.4 phase: a value on the end REPLACES the start one; absent keeps
        // it; never filled once the owning message is sealed.
        if (ev.phase !== undefined && !this.#sealed.has(msg.id)) block.phase = ev.phase;
        setProviderMeta(block, ev.providerMetadata);
        // STREAMED-text citations carrier: attach citations to the
        // sealed block named by `ev.id` — never re-emitted as a duplicate
        // supplement block.
        if (ev.citations !== undefined) block.citations = ev.citations;
        break;
      }

      // ── REASONING blocks ──────────────────────────────────────────────────────
      case "reasoning.start": {
        if (this.#dupBlock(ev.id)) break; // INV-BLOCK
        const msg = this.#targetOf(ev);
        if (msg === undefined) { this.#resync = true; break; }
        const block: AgBlock = {
          type: "reasoning",
          text: "", // seeded — mid-stream result() before any delta must parse
          ...(ev.phase !== undefined ? { phase: ev.phase } : {}), // draft.4 open-string label
          ...(ev.providerMetadata !== undefined ? { providerMetadata: ev.providerMetadata } : {}),
          ...(ev._meta !== undefined ? { _meta: ev._meta } : {}),
          ...(ev.itemId !== undefined ? { itemId: ev.itemId } : {}),
        };
        const index = msg.content.length;
        msg.content.push(block);
        this.#blockPos.set(ev.id, { messageId: msg.id, index });
        break;
      }

      case "reasoning.delta": {
        const pos = this.#blockPos.get(ev.id);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745): a straggler delta into a sealed message, or into
        // any message of a closed turn, parks.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG delta guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "reasoning") break;
        // APPEND delta to text (in-order concat of parts)
        block.text = (block.text ?? "") + ev.delta;
        setProviderMeta(block, ev.providerMetadata);
        break;
      }

      case "reasoning.end": {
        const pos = this.#blockPos.get(ev.id);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745, draft.4): a block-finalizing event into a sealed
        // message, or into any message of a closed turn, parks like a delta.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG finalizer guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "reasoning") break;
        // draft.4 phase: same rule as text.end (end REPLACES, absent keeps, no post-seal fill).
        if (ev.phase !== undefined && !this.#sealed.has(msg.id)) block.phase = ev.phase;
        setProviderMeta(block, ev.providerMetadata);
        if (ev.provider !== undefined) {
          block.provider = ev.provider;
        }
        break;
      }

      case "reasoning.opaque": {
        // REPLACE: set opaque on the reasoning block named by id (replay-load-bearing).
        const pos = this.#blockPos.get(ev.id);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745, draft.4): a block-finalizing event into a sealed
        // message, or into any message of a closed turn, parks like a delta.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG finalizer guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "reasoning") break;
        block.opaque = {
          kind: ev.kind,
          value: ev.value,
          ...(ev.provider !== undefined ? { provider: ev.provider } : {}),
        };
        if (ev.itemId !== undefined) {
          block.itemId = ev.itemId;
        }
        break;
      }

      // ── TOOL-CALL blocks ──────────────────────────────────────────────────────
      case "tool.start": {
        if (this.#dupBlock(ev.toolCallId)) break; // INV-BLOCK
        const msg = this.#targetOf(ev);
        if (msg === undefined) { this.#resync = true; break; }
        const block: AgBlock = {
          type: "tool-call",
          toolCallId: ev.toolCallId,
          name: ev.name,
          // Seed with empty object so a mid-stream result() still parses (must-fix #8).
          input: {},
          ...(ev.serverName !== undefined ? { serverName: ev.serverName } : {}),
          ...(ev.providerExecuted !== undefined ? { providerExecuted: ev.providerExecuted } : {}),
          ...(ev.title !== undefined ? { title: ev.title } : {}),
          ...(ev.toolMetadata !== undefined ? { toolMetadata: ev.toolMetadata } : {}),
          ...(ev.itemId !== undefined ? { itemId: ev.itemId } : {}),
          ...(ev.uiVisibility !== undefined ? { uiVisibility: ev.uiVisibility } : {}),
          ...(ev.approvalCallId !== undefined ? { approvalCallId: ev.approvalCallId } : {}),
          ...(ev.providerMetadata !== undefined ? { providerMetadata: ev.providerMetadata } : {}),
        };
        const index = msg.content.length;
        msg.content.push(block);
        this.#blockPos.set(ev.toolCallId, { messageId: msg.id, index });
        break;
      }

      case "tool.args.delta": {
        // APPEND raw partial-JSON delta to scratch (NEVER authoritative input).
        // INV-MSG (SPEC.md:745): a straggler into a sealed message's tool call parks.
        const argsPos = this.#blockPos.get(ev.toolCallId);
        if (argsPos !== undefined && this.#isClosedTarget(argsPos.messageId)) { this.#resync = true; break; } // INV-MSG delta guard
        const existing = this.#toolArgs.get(ev.toolCallId) ?? "";
        this.#toolArgs.set(ev.toolCallId, existing + ev.delta);
        break;
      }

      case "tool.args.assembled": {
        // AUTHORITATIVE: replace seeded input:{} with the assembled value.
        const pos = this.#blockPos.get(ev.toolCallId);
        if (pos === undefined) break;
        const msg = this.#messages.get(pos.messageId);
        if (msg === undefined) break;
        // INV-MSG (SPEC.md:745, draft.4): a block-finalizing event into a sealed
        // message, or into any message of a closed turn, parks like a delta.
        if (this.#isClosedTarget(msg.id)) { this.#resync = true; break; } // INV-MSG finalizer guard
        const block = msg.content[pos.index];
        if (block === undefined || block.type !== "tool-call") break;
        block.input = ev.input;
        if (ev.signature !== undefined) {
          block.signature = ev.signature;
        }
        if (ev.title !== undefined) {
          block.title = ev.title;
        }
        if (ev.toolMetadata !== undefined) {
          block.toolMetadata = ev.toolMetadata;
        }
        setProviderMeta(block, ev.providerMetadata);
        // Clear scratch now that it's been superseded by the authoritative input.
        this.#toolArgs.delete(ev.toolCallId);
        break;
      }

      // ── TOOL-RESULT blocks ────────────────────────────────────────────────────
      case "tool.done": {
        // INV-BLOCK: a second FINAL (more-less) tool.done for one call parks.
        // INV-BLOCK (rc.1): a more:true after the call's final (more-less) result
        // landed in this invoke parks; a final result is never re-opened within its
        // invoke. #finalToolDone is invoke-scoped (reset at seq 0).
        if (this.#finalToolDone.has(ev.toolCallId)) { this.#resync = true; break; }
        const resultKey = `result:${ev.toolCallId}`;
        const existingPos = this.#blockPos.get(resultKey);

        if (existingPos !== undefined) {
          // MERGE path: a kept-open (more:true) tool-result block exists for this
          // toolCallId; the incoming tool.done (final or next kept-open) folds onto it
          // as a snapshot (draft.4 §5, below).
          const msg = this.#messages.get(existingPos.messageId);
          if (msg === undefined) break;
          const block = msg.content[existingPos.index];
          if (block === undefined || block.type !== "tool-result") break;
          // INV-MSG enforcement: a post-terminal straggler tool.done for a still-open
          // more:true preliminary must never silently mutate a closed turn's already-
          // published content. Resolve the block's owning turn via the
          // #blockPos → messageId → message.turnId chain and park instead of mutating
          // (mirrors the adoption path's closed-turn/sealed guard above).
          if (this.#sealed.has(msg.id) || this.#isClosedTurn(msg.turnId)) {
            this.#resync = true;
            break;
          }
          // Snapshot fold (draft.4 §5): while a
          // result is kept open, every tool.done carries the FULL current result, so
          // a later one REPLACES the payload as a unit. content, outcome, isError,
          // structuredContent, uiData, sideData, errorText, errorCode and
          // pendingInput take the later event's values, and a field it omits is
          // CLEARED: an ok final no longer keeps a kept-open error's
          // isError/errorText, and an error final no longer keeps a kept-open
          // structuredContent. uiData is payload (draft.4):
          // a carried `uiData: null` is STORED as a value ("no
          // view data"), never a retraction; a view's identity that must outlive a
          // snapshot lives on `_meta.ui.resourceUri`, a descriptor below.
          block.content = ev.content;
          this.#did = { landedIn: msg.id, replaced: true };
          replaceOrClear(block, "outcome", ev.outcome);
          replaceOrClear(block, "isError", ev.isError);
          replaceOrClear(block, "structuredContent", ev.structuredContent);
          replaceOrClear(block, "uiData", ev.uiData);
          replaceOrClear(block, "sideData", ev.sideData);
          replaceOrClear(block, "errorText", ev.errorText);
          replaceOrClear(block, "errorCode", ev.errorCode);
          replaceOrClear(block, "pendingInput", ev.pendingInput);
          // Descriptors are replaced only when the later event carries them:
          // toolMetadata and dynamic (SPEC.md:799; as tool.args.assembled treats
          // toolMetadata), and `_meta`, the §0.4 host side-channel, so a kept-open
          // result's MCP-Apps/A2UI card bootstrap survives a final that omits its
          // own (workspace#9). providerMetadata merges by key.
          if (ev.toolMetadata !== undefined) block.toolMetadata = ev.toolMetadata;
          if (ev.dynamic !== undefined) block.dynamic = ev.dynamic;
          // What the call ran with is no part of the payload: a later event that doesn't say it again takes nothing back.
          if (ev.executedInput !== undefined) block.executedInput = ev.executedInput;
          if (ev._meta !== undefined) block._meta = ev._meta;
          setProviderMeta(block, ev.providerMetadata);
          // Typed preliminary flag mirrors the block's `more` state:
          // more:true keeps it set (kept open); the final more-less tool.done
          // clears it and closes the result (removed from open tracking).
          if (ev.more) {
            block.preliminary = true;
          } else {
            delete block.preliminary;
            this.#blockPos.delete(resultKey);
            this.#finalToolDone.add(ev.toolCallId);
            this.#endLiveAsks((ask) => ask.toolCallId === ev.toolCallId);
          }
        } else {
          // CREATE path: first tool.done for this toolCallId.
          let msg: AgMessage | undefined;
          if (ev.messageId !== undefined) {
            // SPEC §5 tool.done row: the landed tool-result message ADOPTS
            // ev.messageId as its own id (stable ToolMessage identity).
            const existing = this.#messages.get(ev.messageId);
            // INV-MSG enforcement: a sealed message, or ANY message of a closed
            // turn — including one that would need to be freshly created — is
            // never a valid adoption target. Resolve the turn this adoption
            // would land in (the existing message's own turnId, or the turn a
            // new message would take) BEFORE either sub-path runs, and park
            // instead of silently attaching/creating past the seal or the
            // turn's binding window. A message with no turnId, or a new one whose
            // turn resolves to none, has no turn open to adoption and parks below,
            // whatever the fold's turns are named.
            const targetTurnKey =
              existing !== undefined
                ? existing.turnId
                : (this.#resolveTurnId(ev.turnId) ?? ev.turnId);
            // A turn that was never legitimately opened (turn.start /
            // subagent.start / a snapshot's turns?) is just as invalid an
            // adoption target as a sealed message or a closed turn: park rather
            // than create a message for it.
            if (
              targetTurnKey === undefined ||
              this.#sealed.has(ev.messageId) ||
              this.#isClosedTurn(targetTurnKey) ||
              !this.#openedTurns.has(targetTurnKey)
            ) {
              this.#resync = true;
              break;
            }
            if (existing !== undefined) {
              msg = existing;
            } else {
              // An opened turn always has its record (turn.start / subagent.start /
              // a snapshot's turns); a held record is never an adoption target.
              const turn = this.#turns.get(targetTurnKey);
              if (turn === undefined) {
                this.#resync = true;
                break;
              }
              // Create new tool-result message with the adopted messageId.
              msg = {
                id: ev.messageId,
                role: "tool",
                content: [],
                turnId: turn.turnId,
                threadId: turn.threadId,
              };
              this.#messages.set(ev.messageId, msg);
            }
          } else {
            msg = this.openMessage(ev.turnId, ev.candidateIndex ?? 0);
          }
          if (msg === undefined) { this.#resync = true; break; }
          const block: AgBlock = {
            type: "tool-result",
            toolCallId: ev.toolCallId,
            content: ev.content,
            ...(ev.outcome !== undefined ? { outcome: ev.outcome } : {}),
            ...(ev.isError !== undefined ? { isError: ev.isError } : {}),
            ...(ev.structuredContent !== undefined ? { structuredContent: ev.structuredContent } : {}),
            ...(ev.uiData !== undefined ? { uiData: ev.uiData } : {}),
            ...(ev.sideData !== undefined ? { sideData: ev.sideData } : {}),
            ...(ev.errorText !== undefined ? { errorText: ev.errorText } : {}),
            ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}),
            ...(ev.toolMetadata !== undefined ? { toolMetadata: ev.toolMetadata } : {}),
            ...(ev.dynamic !== undefined ? { dynamic: ev.dynamic } : {}),
            ...(ev.pendingInput !== undefined ? { pendingInput: ev.pendingInput } : {}),
            ...(ev.executedInput !== undefined ? { executedInput: ev.executedInput } : {}),
            ...(ev.providerMetadata !== undefined ? { providerMetadata: ev.providerMetadata } : {}),
            // workspace#9: the §0.4 host side-channel (MCP-Apps `_meta.ui` /
            // A2UI bootstraps) — mirrors the text.start/reasoning.start carriage.
            ...(ev._meta !== undefined ? { _meta: ev._meta } : {}),
            ...(ev.more === true ? { preliminary: true } : {}),
          };
          const index = msg.content.length;
          msg.content.push(block);
          this.#did = { landedIn: msg.id };
          // If more:true, keep the block open for subsequent merge.
          if (ev.more) {
            this.#blockPos.set(resultKey, { messageId: msg.id, index });
          } else {
            this.#finalToolDone.add(ev.toolCallId);
            this.#endLiveAsks((ask) => ask.toolCallId === ev.toolCallId);
          }
        }
        break;
      }

      // ── CONTENT.BLOCK ────────────────────────────────────────────────────────
      case "content.block": {
        // Transient at event level: skip (live-only, never folded).
        if (ev.transient === true) break;
        // Transient at block level (data block): skip.
        if (ev.block.type === "data" && ev.block.transient === true) break;

        const msg = this.#targetOf(ev);
        if (msg === undefined) { this.#resync = true; break; }

        // Same-id REPLACE-in-place: only data blocks carry id?.
        if (ev.block.type === "data" && ev.block.id !== undefined) {
          const existingPos = this.#blockPos.get(ev.block.id);
          if (existingPos !== undefined && existingPos.messageId === msg.id) {
            // REPLACE in place — same position, preserve byte-order.
            msg.content[existingPos.index] = ev.block;
            break;
          }
        }

        // APPEND: push the block and (for blocks with an id) register the position.
        const index = msg.content.length;
        msg.content.push(ev.block);
        if (ev.block.type === "data" && ev.block.id !== undefined) {
          this.#blockPos.set(ev.block.id, { messageId: msg.id, index });
        }
        break;
      }

      // ── MESSAGE.METADATA ─────────────────────────────────────────────────────
      case "message.metadata": {
        // Resolve the target message: by explicit messageId or the open assistant message.
        let msg: AgMessage | undefined;
        if (ev.messageId !== undefined) {
          msg = this.#messages.get(ev.messageId);
        } else {
          // Fall back to the open message for the event's turnId (base carries turnId?).
          msg = this.openMessage(ev.turnId, 0);
        }
        if (msg === undefined) break;
        // Shallow merge REPLACE-by-key into msg.metadata (create if absent).
        msg.metadata = { ...(msg.metadata ?? {}), ...ev.metadata } as typeof msg.metadata;
        break;
      }

      // ── TURN-RECORD events (R5) ───────────────────────────────────────────────

      case "turn.done": {
        // INV-OWNER (draft.4 §5.0): a terminal for a turn this fold never saw
        // opened is not an unresolvable owner: it folds onto no turn record and
        // does not park. A CORE client that ignores subagent.*, or a fold whose
        // opener was dropped, sees exactly this; a producer's lone terminal fails
        // the §10 producer turn-open leg instead of minting a stub record here.
        if (!this.#seenOpened.has(ev.turnId)) break;
        const turn = this.#seenTurnRecord(ev.turnId);
        if (turn === undefined) break;
        // draft.5 INV-MSG: a turn.done for a closed turn parks, writing nothing,
        // unless it is the paused refresh.
        if (!this.#terminalMayFold(turn, ev.outcome.type === "paused")) break;
        turn.finishReason = ev.finishReason;
        // draft.4: the native finish value, verbatim, beside its mapped reason.
        if (ev.finishReasonRaw !== undefined) turn.finishReasonRaw = ev.finishReasonRaw;
        // Usage is recorded VERBATIM — NO de-cumulation (spec §8.4; normalizer duty).
        if (ev.usage !== undefined) turn.usage = ev.usage;
        if (ev.safety !== undefined) turn.safety = ev.safety;
        if (ev.taskState !== undefined) turn.taskState = ev.taskState;
        turn.outcome = ev.outcome;
        // If outcome is paused, record the asks at the top-level asks[] too.
        if (ev.outcome.type === "paused") {
          turn.asks = ev.outcome.asks;
        }
        // messageMetadata: REPLACE the whole messageMetadata bag of the message named
        // by turn.done.messageId when present, else of the open message of this turn
        // (§5 turn.done row, §13.10). No per-key merge.
        // (Read happens BEFORE the binding window closes below.)
        if (ev.messageMetadata !== undefined) {
          const msg = ev.messageId !== undefined ? this.#messages.get(ev.messageId) : this.openMessage(ev.turnId, 0);
          if (msg !== undefined) {
            msg.messageMetadata = ev.messageMetadata;
          }
        }
        // INV-MSG binding window: no blocks attach to a closed turn's messages.
        this.#closeTurnWindow(ev.turnId);
        this.#evictTurnScratch(ev.turnId);
        break;
      }

      case "turn.error": {
        // Non-folding into content; sets outcome={type:"error",...} on the turn record.
        // INV-OWNER, as turn.done, for a NAMED turnId. A turnId-less terminal resolves to
        // the sole OPEN turn, never a closed one; with none or several open its
        // owner is unresolvable and the fold parks (INV-OWNER, draft.5).
        if (ev.turnId !== undefined && !this.#seenOpened.has(ev.turnId)) break;
        const owner = ev.turnId ?? this.#soleOpenTurn();
        if (owner === undefined) { this.#resync = true; break; }
        const turn = this.#seenTurnRecord(owner);
        if (turn === undefined) break;
        // draft.5 INV-MSG: a turn.error for a closed turn parks, writing nothing.
        if (!this.#terminalMayFold(turn, false)) break;
        // draft.5: `code` and `retriable` are recorded when turn.error carries them.
        // `retriable` is the producer's judgement; an absent one stays absent
        // (unstated, never coerced to false). A non-terminal `error` never folds it.
        turn.outcome = {
          type: "error",
          message: ev.message,
          ...(ev.code !== undefined ? { code: ev.code } : {}),
          ...(ev.retriable !== undefined ? { retriable: ev.retriable } : {}),
        };
        // Usage is recorded VERBATIM — NO de-cumulation (mirrors turn.done; normalizer duty).
        if (ev.usage !== undefined) turn.usage = ev.usage;
        // INV-MSG binding window: no blocks attach to a closed turn's messages.
        this.#closeTurnWindow(turn.turnId);
        this.#evictTurnScratch(turn.turnId);
        break;
      }

      case "turn.abort": {
        // Non-folding into content; sets a dedicated aborted outcome on the turn record
        // (symmetric with turn.error). taskState is verbatim-A2A only and is NEVER
        // reducer-invented — it stays whatever a prior turn.done left it as.
        // INV-OWNER, as turn.done, for a NAMED turnId. A turnId-less terminal resolves to
        // the sole OPEN turn, never a closed one; with none or several open its
        // owner is unresolvable and the fold parks (INV-OWNER, draft.5).
        if (ev.turnId !== undefined && !this.#seenOpened.has(ev.turnId)) break;
        const owner = ev.turnId ?? this.#soleOpenTurn();
        if (owner === undefined) { this.#resync = true; break; }
        const turn = this.#seenTurnRecord(owner);
        if (turn === undefined) break;
        // draft.5 INV-MSG: a turn.abort for a closed turn parks, writing nothing.
        if (!this.#terminalMayFold(turn, false)) break;
        turn.outcome = { type: "aborted", ...(ev.reason !== undefined ? { reason: ev.reason } : {}) };
        // INV-MSG binding window: no blocks attach to a closed turn's messages.
        this.#closeTurnWindow(turn.turnId);
        this.#evictTurnScratch(turn.turnId);
        break;
      }

      case "source": {
        // Append sourceId to the turn's sourceIds[] in order (preserve groundingChunks order),
        // AND land the FULL record (payload/chunkIndex/providerMetadata) on sources[] so
        // citations can resolve post-fold — sourceIds[] stays as the derived index.
        const turn = this.#landingRecord(ev.turnId);
        if (turn === undefined) break;
        if (turn.sourceIds === undefined) {
          turn.sourceIds = [];
        }
        turn.sourceIds.push(ev.sourceId);
        if (turn.sources === undefined) {
          turn.sources = [];
        }
        turn.sources.push({
          sourceId: ev.sourceId,
          source: ev.source,
          ...(ev.chunkIndex !== undefined ? { chunkIndex: ev.chunkIndex } : {}),
          ...(ev.providerMetadata !== undefined ? { providerMetadata: ev.providerMetadata } : {}),
        });
        break;
      }

      case "handoff": {
        // Push an AgHandoffRecord onto the turn's handoffs[].
        const turn = this.#landingRecord(ev.turnId);
        if (turn === undefined) break;
        if (turn.handoffs === undefined) {
          turn.handoffs = [];
        }
        const record: AgHandoffRecord = {
          ...(ev.kind !== undefined ? { kind: ev.kind } : {}),
          ...(ev.fromAgentId !== undefined ? { fromAgentId: ev.fromAgentId } : {}),
          ...(ev.toAgentId !== undefined ? { toAgentId: ev.toAgentId } : {}),
          ...(ev.toAgentName !== undefined ? { toAgentName: ev.toAgentName } : {}),
        };
        turn.handoffs.push(record);
        break;
      }

      case "prompt.blocked": {
        // Record safety[] on the turn (merge — append to existing safety, or create) AND
        // land the dedicated promptBlocked record {reason, safety?} so the REQUIRED reason
        // and the blockedness itself survive the fold — a bare-reason block used to fold to
        // ZERO trace.
        const turn = this.#landingRecord(ev.turnId);
        if (turn === undefined) break;
        if (ev.safety !== undefined) {
          if (turn.safety === undefined) {
            turn.safety = [...ev.safety];
          } else {
            turn.safety = [...turn.safety, ...ev.safety];
          }
        }
        turn.promptBlocked = {
          reason: ev.reason,
          ...(ev.reasonRaw !== undefined ? { reasonRaw: ev.reasonRaw } : {}),
          ...(ev.safety !== undefined ? { safety: ev.safety } : {}),
        };
        break;
      }

      case "guardrail.result": {
        // Push a guardrail evaluation record onto the turn's guardrails[].
        const turn = this.#landingRecord(ev.turnId);
        if (turn === undefined) break;
        if (turn.guardrails === undefined) {
          turn.guardrails = [];
        }
        turn.guardrails.push({
          target: ev.target,
          passed: ev.passed,
          ...(ev.action !== undefined ? { action: ev.action } : {}),
          ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
          ...(ev.guardrailName !== undefined ? { guardrailName: ev.guardrailName } : {}),
          ...(ev.safety !== undefined ? { safety: ev.safety } : {}),
        });
        break;
      }

      case "display.required": {
        // MUST NOT drop (ToS). Push {provider, html} onto turn's displayRequired[].
        const turn = this.#landingRecord(ev.turnId, true);
        if (turn === undefined) break;
        if (turn.displayRequired === undefined) {
          turn.displayRequired = [];
        }
        const entry: AgDisplayRequired = { provider: ev.provider, html: ev.html };
        turn.displayRequired.push(entry);
        break;
      }

      case "agent.capabilities": {
        // SPEC §5: "Record the agent's AgCapabilities on the turn (first-turn negotiation)."
        // Fold ev.capabilities onto the AgTurnRecord for the owning turn.
        const turn = this.#landingRecord(ev.turnId);
        if (turn === undefined) break;
        turn.capabilities = ev.capabilities;
        break;
      }

      // ── ARTIFACT side-channel (R7) ─────────────────────────────────────────────
      case "artifact.start": {
        // Create a new AgArtifact entry in #artifacts.
        const artifact: AgArtifact = {
          artifactId: ev.artifactId,
          turnId: ev.turnId,
          threadId: ev.threadId,
          parts: [],
          ...(ev.name !== undefined ? { name: ev.name } : {}),
          ...(ev.description !== undefined ? { description: ev.description } : {}),
          ...(ev.extensions !== undefined ? { extensions: ev.extensions } : {}),
        };
        this.#artifacts.set(ev.artifactId, artifact);
        this.#rootThread ??= ev.threadId;
        this.#releaseHeldNested();
        break;
      }

      case "artifact.delta": {
        // Append or concatenate onto the artifact's parts[].
        const artifact = this.#artifacts.get(ev.artifactId);
        if (artifact === undefined) break;
        if (ev.append === false) {
          // START a new part: push a shallow copy of the incoming part so that
          // subsequent in-place text concatenation (append:true) does NOT mutate
          // the original event object.  The caller may be replaying the same
          // event array twice (batch vs. incremental), so aliasing must be broken here.
          artifact.parts.push({ ...ev.part });
        } else {
          // CONCATENATE onto the last part.
          const last = artifact.parts[artifact.parts.length - 1];
          if (last !== undefined && last.type === "text" && ev.part.type === "text") {
            // Both are text blocks: append the text in-place.
            last.text += ev.part.text;
          } else {
            // Incompatible types or empty parts array: push a SHALLOW COPY (same
            // aliasing discipline as the append:false path above) so a following
            // append:true in-place concat can't mutate the original event object.
            artifact.parts.push({ ...ev.part });
          }
        }
        break;
      }

      case "artifact.end": {
        // Finalize the artifact. No further parts; nothing to do beyond leaving it
        // in #artifacts. The lastChunk:true flag is informational only.
        break;
      }

      // ── SHARED STATE side-channel (R8) ───────────────────────────────────────

      case "state.snapshot": {
        // REPLACE #state wholesale with the incoming snapshot value.
        // It clears the state part, and never the message part: it holds no message.
        this.#state = ev.snapshot;
        this.#stateWaits = false;
        break;
      }

      case "state.delta": {
        // The copy is not current, so a change of it says nothing. A state.snapshot comes in its place.
        if (this.#stateWaits) break;
        // Apply patch to #state using a tightened discriminator:
        //
        //   Array.isArray(patch)                 → RFC-6902 via applyPatch (R6)
        //   typeof patch === "object" && != null  → key-replace: each top-level key set whole (draft.4)
        //   else (scalar / null)                  → explicit no-op
        //     (documented: a future third source may extend this discriminator;
        //      scalars are NOT an error and must NOT set #resync)
        const patch = ev.patch;
        if (Array.isArray(patch)) {
          // RFC-6902 path: requires an existing document to patch against.
          if (this.#state === undefined) {
            // An empty patch applies no operation: nothing to resync, and the
            // state stays absent.
            if (patch.length === 0) break;
            // No document to apply the patch to — signal resync (same semantics
            // as memory.write patch against a never-seeded record).
            this.#stateWaits = true;
            break;
          }
          const result = applyPatch(this.#state, patch);
          if (!result.ok || exceedsDepth(result.value, STORED_VALUE_MAX_DEPTH)) {
            // applyPatch failed, or its result nests deeper than a
            // state.snapshot could carry — signal resync; leave #state unchanged.
            this.#stateWaits = true;
            break;
          }
          this.#state = result.value;
        } else if (typeof patch === "object" && patch !== null) {
          // Key-replace (draft.4 §5): each top-level key
          // of the patch REPLACES #state[key] whole, which is how ADK applies
          // a stateDelta (sessions/state.js State.set). draft.3 merged one
          // level deep: a write that rewrote part of an object-valued key kept
          // the stale members (state-fold-gemini38: {cfg:{a:1,b:2}} then
          // {cfg:{a:5}} folded to {cfg:{a:5,b:2}} where ADK holds {cfg:{a:5}}),
          // and two partial writes to one key could assemble an object neither
          // write held. null is stored as a value. #state starts as {}
          // when it is absent or not an object.
          // Keys are DEFINED, never assigned, so an own `__proto__` key of a
          // hand-built patch never selects the state's prototype.
          const base: { [k: string]: JsonValue } =
            this.#state !== undefined && typeof this.#state === "object" && !Array.isArray(this.#state)
              ? { ...this.#state }
              : {};
          for (const key of Object.keys(patch)) {
            const value = patch[key];
            if (value !== undefined) {
              // Copy-isolated from the event, as the capstone C1/C2 fixes require.
              Object.defineProperty(base, key, { value: cloneValue(value), enumerable: true, writable: true, configurable: true });
            }
          }
          this.#state = base;
        }
        // else: scalar or null patch — explicit no-op. A future third source may
        // extend this discriminator deliberately; do NOT crash or set #resync.
        break;
      }

      // ── MEMORY side-channel (R7) ──────────────────────────────────────────────
      case "memory.write": {
        // Memory records are keyed by `${scope}${key ?? ""}`.
        const memKey = `${ev.scope}${ev.key ?? ""}`;

        if (ev.value !== undefined) {
          // SET path: create or replace the record.
          const record: AgMemoryRecord = {
            scope: ev.scope,
            ...(ev.key !== undefined ? { key: ev.key } : {}),
            value: ev.value,
            ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
            ...(ev.durable !== undefined ? { durable: ev.durable } : {}),
            ...(ev.turnId !== undefined ? { turnId: ev.turnId } : {}),
            ...(ev._meta !== undefined ? { _meta: ev._meta } : {}),
          };
          this.#memory.set(memKey, record);
        } else if (ev.patch !== undefined) {
          // PATCH path: mutate an existing record via R6 applyPatch.
          const existing = this.#memory.get(memKey);
          if (existing === undefined) {
            // An empty patch applies no operation: no record, no resync.
            if (Array.isArray(ev.patch) && ev.patch.length === 0) break;
            // NEVER seed from {} — set resync flag and bail.
            this.#resync = true;
            break;
          }
          const result = applyPatch(existing.value, ev.patch);
          if (!result.ok || exceedsDepth(result.value, STORED_VALUE_MAX_DEPTH)) {
            // applyPatch failed, or its result nests deeper than a memory.write
            // value could — set resync flag and leave record unchanged.
            this.#resync = true;
            break;
          }
          // Update value in-place; also update optional metadata from the event.
          existing.value = result.value;
          if (ev.reason !== undefined) existing.reason = ev.reason;
          if (ev.durable !== undefined) existing.durable = ev.durable;
          if (ev._meta !== undefined) existing._meta = ev._meta;
        }
        break;
      }

      // ── MESSAGE.REMOVE (R9) ──────────────────────────────────────────────────
      case "message.remove": {
        if (ev.id === REMOVE_ALL) {
          // REMOVE_ALL: remove every message of exactly the given turnId.
          // Parse-enforced: id===REMOVE_ALL without turnId is already rejected.
          const targetTurnId = ev.turnId;
          if (targetTurnId === undefined) break; // parse-rejected; should not reach
          const toRemove: string[] = [];
          for (const [msgId, msg] of this.#messages) {
            if (msg.turnId === targetTurnId) {
              toRemove.push(msgId);
            }
          }
          this.#did = { removed: toRemove };
          // Zero matches = deterministic no-op (not an error).
          for (const msgId of toRemove) {
            this.#removeMessage(msgId);
          }
        } else {
          this.#removeMessage(ev.id);
        }
        break;
      }

      // ── MESSAGES.SNAPSHOT (R9) ───────────────────────────────────────────────
      // ── REPORTS ABOUT WORK ── side-channels; no owning turn, and no message, block or turn record moves.
      case "input.update": {
        for (const one of ev.inputs) {
          const held = this.#inputs.get(one.inputId);
          if (held !== undefined && one.reportNumber <= held.reportNumber) continue;
          this.#inputs.set(one.inputId, { ...one, threadId: ev.threadId });
          // A report without `asks` says nothing of them. One with the list names every ask of the input that is open.
          if (one.asks === undefined) continue;
          const open = new Set(one.asks.map((ask) => ask.askId));
          this.#endLiveAsks((ask, key) => {
            const inputs = this.#inputsOf(this.#topTurnOf(ask.turnId));
            if (!inputs.has(one.inputId)) return false;
            const unnamed = this.#unnamedBy.get(key) ?? new Set<string>();
            this.#unnamedBy.set(key, unnamed);
            if (open.has(ask.askId)) unnamed.delete(one.inputId);
            else unnamed.add(one.inputId);
            return [...inputs].every((inputId) => unnamed.has(inputId));
          });
        }
        break;
      }
      case "tool.late.result": {
        const { threadId, toolCallId, resultMessageId, status, statusRaw, content } = ev;
        const one: AgLateResult = {
          threadId,
          toolCallId,
          ...(resultMessageId !== undefined ? { resultMessageId } : {}),
          status,
          ...(statusRaw !== undefined ? { statusRaw } : {}),
          ...(content !== undefined ? { content } : {}),
        };
        this.#lateResults.set(lateKey(one), one);
        break;
      }

      case "messages.snapshot": {
        // cloneValue each incoming array at store time so a later in-place
        // mutation (turn.done/source/text.delta/memory.write patch onto a
        // snapshot-seeded record) can NOT write through into the original event
        // object — otherwise a re-fold (batch vs incremental) of the same array
        // diverges (same aliasing discipline as result()/applyPatch).
        // ALWAYS replace #messages.
        this.#messages = new Map(cloneValue(ev.messages).map((m) => [m.id, m]));

        // CONDITIONALLY replace #turns (only if turns? present in event).
        if (ev.turns !== undefined) {
          this.#turns = new Map(cloneValue(ev.turns).map((t) => [t.turnId, t]));
          // The snapshot's turns are authoritative for a landing held before it,
          // except a display.required: it MUST NOT be dropped by a reducer and is
          // held, never discarded, until its turn's thread is known (§5, §13.3).
          // Only those entries stay held; the other landings go.
          const kept: Map<string, { record: AgTurnRecord; landings: number; dr: number }> = new Map();
          let keptLandings = 0;
          for (const [turnId, held] of this.#held) {
            const entries = held.record.displayRequired;
            if (entries === undefined || entries.length === 0) continue;
            kept.set(turnId, { record: { turnId, threadId: "", displayRequired: entries }, landings: 0, dr: entries.length });
            keptLandings += entries.length;
          }
          this.#held = kept;
          this.#heldLandings = 0;
          this.#heldDrLandings = keptLandings;
          // ...and a held nested record goes with them, keeping only its
          // display.required landings, placed below.
          this.#heldNested.clear();
        }

        // CONDITIONALLY replace #artifacts (only if artifacts? present in event).
        if (ev.artifacts !== undefined) {
          this.#artifacts = new Map(cloneValue(ev.artifacts).map((a) => [a.artifactId, a]));
        }

        // CONDITIONALLY replace ONLY scope==="thread" memory records.
        // Rebuild: [surviving non-thread records in insertion order, then snapshot's thread records].
        if (ev.memory !== undefined) {
          const nonThread: [string, AgMemoryRecord][] = [];
          for (const [k, rec] of this.#memory) {
            if (rec.scope !== "thread") {
              nonThread.push([k, rec]);
            }
          }
          const snapshotThread: [string, AgMemoryRecord][] = cloneValue(ev.memory)
            .filter((rec) => rec.scope === "thread")
            .map((rec) => [`${rec.scope}${rec.key ?? ""}`, rec]);
          this.#memory = new Map([...nonThread, ...snapshotThread]);
        }

        if (ev.lateResults !== undefined) this.#lateResults = new Map(cloneValue(ev.lateResults).map((one) => [lateKey(one), one]));
        // A report the fold holds with a greater number is newer than the snapshot's.
        if (ev.inputs !== undefined) {
          const held = this.#inputs;
          this.#inputs = new Map();
          for (const one of cloneValue(ev.inputs)) {
            const before = held.get(one.inputId);
            if (before !== undefined && before.reportNumber > one.reportNumber) this.#inputs.set(one.inputId, before);
            else if (!(Number(this.#inputs.get(one.inputId)?.reportNumber) >= one.reportNumber)) this.#inputs.set(one.inputId, one);
          }
        }

        // Clear the transient scratch (draft.5 §5 messages.snapshot row): per-
        // toolCallId arg scratch, reasoning signature scratch, open-message
        // pointers, message seals and block positions; open/un-sealed blocks go
        // with the #messages REPLACE above. INV-BLOCK's invoke-scoped id sets are
        // NOT cleared (only a 0-restart resets them). Turn closure is not
        // scratch: it follows the turn records this arm leaves in the fold
        // (INV-MSG, #isClosedTurn), so carried turns bring their outcomes and a
        // turns-omitting snapshot keeps every record, and with it every closure.
        this.#toolArgs = new Map();
        this.#openMsg = new Map();
        this.#open = new Set();
        this.#sealed = new Set();
        this.#blockPos = new Map();
        // #restartedSinceClose is NOT cleared: a snapshot folds no terminal (draft.5 INV-MSG).
        // A snapshot-restored turn counts as opened: reseed #openedTurns from
        // the replaced turns in lockstep with #turns above; a turns-omitting
        // snapshot re-seeds it from the records it keeps.
        this.#openedTurns = ev.turns !== undefined
          ? new Set(ev.turns.map((t) => t.turnId))
          : new Set(this.#turns.keys());
        // draft.4: a snapshot that carries `turns` is
        // authoritative, so seen becomes exactly its turns plus its messages'
        // turns (a turn seen before it and absent from it is no longer seen);
        // one that omits `turns` keeps what was seen and adds its messages'
        // turns. Never rebuilt from #turns (a source/handoff/guardrail event
        // can have minted a stub record for a turn nobody opened). A
        // message-carried turn takes the thread of this snapshot's first
        // message with that turnId and a threadId, else none.
        if (ev.turns !== undefined) this.#seenOpened = new Map(ev.turns.map((t) => [t.turnId, t.threadId]));
        const snapshotTurnIds = new Set((ev.turns ?? []).map((t) => t.turnId));
        const messageThread = new Map<string, string | undefined>();
        for (const m of ev.messages) {
          if (m.turnId === undefined || snapshotTurnIds.has(m.turnId)) continue;
          if (messageThread.get(m.turnId) === undefined) messageThread.set(m.turnId, m.threadId);
        }
        for (const [turnId, threadId] of messageThread) this.#seenOpened.set(turnId, threadId);
        // draft.5 INV-OWNER: a held record whose thread this snapshot taught is adopted onto
        // it. #openedTurns was seeded above from records with a known thread
        // only, so an adopted record is not an adoption target by this snapshot.
        // A held record for a turn the snapshot itself carries joins that record
        // instead of replacing it: only display.required entries survive a
        // turns-carrying snapshot. Each held entry matches at most one entry the
        // snapshot's record already carried (the same landing, folded by the
        // snapshot's producer); an unmatched one is appended, so repeated entries
        // keep their count.
        for (const turnId of [...this.#held.keys()]) {
          const threadId = this.#seenOpened.get(turnId);
          if (threadId === undefined || this.#heldNested.has(turnId)) continue;
          const present = this.#turns.get(turnId);
          if (present === undefined) {
            this.#adoptHeld(turnId, threadId);
            continue;
          }
          const held = this.#held.get(turnId)!;
          this.#held.delete(turnId);
          this.#heldLandings -= held.landings;
          this.#heldDrLandings -= held.dr;
          const list = (present.displayRequired ??= []);
          const unmatched = [...list];
          for (const entry of held.record.displayRequired ?? []) {
            const i = unmatched.findIndex((e) => e.provider === entry.provider && e.html === entry.html);
            if (i >= 0) unmatched.splice(i, 1);
            else list.push(entry);
          }
        }

        // The root thread: the first threadId the snapshot carried, in its turns, else its messages.
        this.#rootThread ??= ev.turns?.find((t) => t.threadId !== undefined)?.threadId ?? ev.messages.find((m) => m.threadId !== undefined)?.threadId;
        this.#releaseHeldNested();

        // Un-park.
        // A question of a turn that the conversation doesn't hold, or that has closed, is over; so is one whose call has a
        // result. Any other may still wait.
        this.#endLiveAsks(
          (ask) =>
            !this.#turns.has(ask.turnId) ||
            this.#isClosedTurn(ask.turnId) ||
            [...this.#messages.values()].some((m) => m.turnId === ask.turnId && m.content.some((b) => b.type === "tool-result" && b.toolCallId === ask.toolCallId && b.preliminary !== true)),
        );
        this.#resync = false;
        break;
      }

      // ── LIVE-ONLY / NON-FOLDING (R9) ─────────────────────────────────────────
      // These events produce NO change to the fold result.
      // `error` (bare advisory) and `hitl.ask`; an ask of a run that goes on is
      // held beside the result, for `liveAsks`.
      // (Note: `turn.error` and `turn.abort` are NOT here — they fold in R5.)
      case "hitl.ask": {
        const turnId = this.#resolveTurnId(ev.turnId);
        if (ev.duringRun !== true || turnId === undefined || this.#isClosedTurn(turnId)) break;
        // An `askId` counts within its turn: another turn can use it for another ask.
        const key = JSON.stringify([turnId, ev.askId]);
        const { type: _type, seq: _seq, ...ask } = ev;
        if (!this.#liveAsks.has(key)) this.#liveAsks.set(key, { ...ask, turnId });
        break;
      }
      case "error":
        // Live-only: deliberate no-op. No accumulator mutation.
        break;

      // All other event types are handled by later tasks (R6–R10).
      default:
        break;
    }
  }

  /**
   * Remove a single message by id from #messages, its content blocks' #blockPos
   * entries (guarded by messageId match), and revert the #openMsg pointer for
   * its partition to the last still-present, not-#sealed message in insertion order.
   *
   * The block-creating handlers that call openMessage() already set #resync when
   * the pointer is missing (none), so we only need to update the pointer here.
   */
  #removeMessage(msgId: string): void {
    const msg = this.#messages.get(msgId);
    if (msg === undefined) return; // no-op if not found

    // Remove #blockPos entries ONLY when their stored messageId matches.
    // This guards against corrupting blocks in other partitions that share a block id.
    for (const [blockId, pos] of this.#blockPos) {
      if (pos.messageId === msgId) {
        this.#blockPos.delete(blockId);
        // Clear the per-block scratch buffer too (same block-id / toolCallId key),
        // else a stale arg buffer leaks into a LATER message that
        // reuses the same id (cross-task scratch leak — byte-identity can't catch it
        // because it corrupts batch AND incremental identically).
        this.#toolArgs.delete(blockId);
        // INV-BLOCK is about ids PRESENT in the fold (SPEC INV-BLOCK): a removed
        // block's id is no longer present, so a later *.start may reuse it.
        this.#invokeBlockIds.delete(blockId);
      }
    }

    // Remove from #messages.
    this.#messages.delete(msgId);
    // Remove from #sealed if sealed.
    this.#sealed.delete(msgId);
    this.#open.delete(msgId);

    // ── Pointer-revert ────────────────────────────────────────────────────────
    // Determine the partition key for this message.
    const turnId = msg.turnId;
    if (turnId === undefined) return; // no partition to revert
    const candIdx = msg.candidateIndex ?? 0;
    const pk = partKey(turnId, candIdx);

    // Check if the removed message was the current open pointer.
    const currentOpen = this.#openMsg.get(pk);
    if (currentOpen !== msgId) return; // pointer was not pointing to this message; done.

    // Revert: find the LAST still-present, not-#sealed message of this partition
    // in #messages insertion order.
    let revertTo: string | undefined = undefined;
    for (const [id, m] of this.#messages) {
      if (m.turnId === turnId && (m.candidateIndex ?? 0) === candIdx && !this.#sealed.has(id)) {
        revertTo = id; // keep scanning — we want the LAST one
      }
    }

    if (revertTo !== undefined) {
      this.#openMsg.set(pk, revertTo);
      this.#open.add(revertTo);
    } else {
      // No valid prior message: delete the pointer (none).
      this.#openMsg.delete(pk);
      // A subsequent block-creating event with no pointer will set #resync
      // via the openMessage() stub → #resync path in the block handlers.
    }
  }

  /**
   * Return the open `AgMessage` for a given `(turnId, candidateIndex)` partition.
   *
   * Routing rule (spec §5): ALWAYS by the event's own `turnId`. When a single
   * turn is open and the event omits `turnId`, defaults to that sole open turn.
   * A missing pointer is a no-op stub here (resync-on-missing-pointer is R9).
   *
   * R2/R3/R4 reuse this method to attach blocks to the correct message.
   *
   * @param turnId         The event's `turnId`, or `undefined` for omitted single-turn.
   * @param candidateIndex The event's `candidateIndex` (absent → 0).
   */
  openMessage(turnId: string | undefined, candidateIndex: number = 0): AgMessage | undefined {
    const resolvedTurnId = this.#resolveTurnId(turnId);
    if (resolvedTurnId === undefined) return undefined;
    const msgId = this.#openMsg.get(partKey(resolvedTurnId, candidateIndex));
    if (msgId === undefined) return undefined;
    // INV-MSG: a sealed message is never an attach target (belt-and-braces —
    // message.end already clears the pointer; this covers any path that
    // doesn't go through that clear, e.g. a future direct pointer mutation).
    if (this.#sealed.has(msgId)) return undefined;
    return this.#messages.get(msgId);
  }

  /**
   * The message that a start of a block attaches to (§5 Message partitioning). A `messageId` that names an open message of the
   * event's turn decides, whatever `candidateIndex` the event carries. One that names a message which isn't that finds
   * nothing, and the fold waits for a snapshot. One that nobody holds says nothing.
   */
  #targetOf(ev: { turnId?: string | undefined; messageId?: string | undefined; candidateIndex?: number | undefined }): AgMessage | undefined {
    const id = ev.messageId;
    if (id === undefined || (!this.#messages.has(id) && !this.#sealed.has(id))) return this.openMessage(ev.turnId, ev.candidateIndex ?? 0);
    const named = this.#messages.get(id);
    const turnId = this.#resolveTurnId(ev.turnId);
    return named !== undefined && this.#open.has(id) && turnId !== undefined && named.turnId === turnId && !this.#isClosedTurn(turnId) ? named : undefined;
  }

  /**
   * Delete every open-message pointer belonging to a closed turn (INV-MSG).
   * Closure itself is the record's `outcome`, set by the terminal arm before
   * this runs (#isClosedTurn); this only evicts the turn's open-message pointers.
   */
  #closeTurnWindow(turnId: string | undefined): void {
    const resolved = this.#resolveTurnId(turnId);
    if (resolved === undefined) return;
    for (const [pk] of this.#openMsg) {
      // An id can hold a space, so the whole of it has to be the same.
      if (pk.slice(0, pk.lastIndexOf(" ")) === resolved) this.#openMsg.delete(pk);
    }
  }

  /**
   * Evict dangling per-block streaming scratch owned by a closed turn:
   * #toolArgs entries are otherwise reclaimed only on
   * assembled/seal/snapshot — an errored/aborted turn leaks them and a reused
   * per-invoke block id in a LATER turn would concatenate stale scratch.
   */
  #evictTurnScratch(turnId: string | undefined): void {
    const resolved = this.#resolveTurnId(turnId);
    if (resolved === undefined) return;
    for (const [blockId, pos] of this.#blockPos) {
      const msg = this.#messages.get(pos.messageId);
      if (msg?.turnId === resolved) {
        this.#toolArgs.delete(blockId);
        // A result so far is kept open until its turn closes (§5 tool.done). Its block stays as it is, and a later result for
        // the call lands where its own turn and message put it.
        if (msg.content[pos.index]?.type === "tool-result") this.#blockPos.delete(blockId);
      }
    }
    this.#endLiveAsks((ask) => ask.turnId === resolved);
  }

  #endLiveAsks(isOver: (ask: AgLiveAsk, key: string) => boolean): void {
    for (const [key, ask] of this.#liveAsks) {
      if (!isOver(ask, key)) continue;
      this.#liveAsks.delete(key);
      this.#unnamedBy.delete(key);
    }
  }

  /** The inputs that a turn belongs to, by itself or by the host's reports. */
  #inputsOf(turnId: string): Set<string> {
    const inputs = new Set(this.#turns.get(turnId)?.inputIds);
    for (const { inputId, turnIds } of this.#inputs.values()) if (turnIds?.includes(turnId) === true) inputs.add(inputId);
    return inputs;
  }

  /** The turn at the top of a nested one, as far as the fold knows. */
  #topTurnOf(turnId: string): string {
    let top = turnId;
    for (const seen = new Set<string>(); !seen.has(top); ) {
      seen.add(top);
      top = this.#turns.get(top)?.parentTurnId ?? top;
    }
    return top;
  }

  /**
   * Resolve a possibly-omitted turnId.
   *
   * If `turnId` is provided, return it verbatim.
   * If omitted and exactly one turn is open, return that turn's id.
   * Otherwise return `undefined` (ambiguous / no turns open).
   */
  /** INV-MSG: true when the message is sealed or its turn has closed (the closed-turn half). */
  #isClosedTarget(messageId: string): boolean {
    if (this.#sealed.has(messageId)) return true;
    return this.#isClosedTurn(this.#messages.get(messageId)?.turnId);
  }

  /**
   * INV-MSG (draft.5: closure follows the records): a turn is closed
   * while the fold holds a turn record for it that carries an `outcome`. Only a
   * folded turn.done / turn.error / turn.abort sets one, so a terminal that
   * folds onto no record closes nothing; a messages.snapshot changes closure
   * only through the records its §5 per-container rule leaves in the fold. No
   * message of a closed turn (sealed or not, existing or not yet created) is a
   * valid attach or adoption target. `key` is a resolved turnId, or undefined
   * for a message with no turnId, which names no record.
   */
  #isClosedTurn(key: string | undefined): boolean {
    return key !== undefined && (this.#turns.get(key) ?? this.#held.get(key)?.record)?.outcome !== undefined;
  }

  /**
   * draft.5 §5.0 INV-MSG / INV-TURN: may a terminal fold onto `turn`? A turn
   * whose record carries an outcome is closed (#isClosedTurn), and a
   * turn.done, turn.error or turn.abort for it is a reduce()-error: the fold
   * parks and nothing is written, whatever the outcome and whether or not it
   * repeats the recorded one. The one exception is the paused refresh: a
   * turn.done{paused} (`pausedDone`) for a turn whose recorded outcome is
   * paused and which a turn.start has named since its last terminal folded. It
   * folds through the arm's ordinary writes (outcome and asks replace; a field
   * it omits keeps its recorded value), and the turn stays closed. A terminal
   * that folds consumes that turn.start.
   */
  #terminalMayFold(turn: AgTurnRecord, pausedDone: boolean): boolean {
    if (turn.outcome !== undefined) {
      const refresh = pausedDone && turn.outcome.type === "paused" && this.#restartedSinceClose.has(turn.turnId);
      if (!refresh) {
        this.#resync = true;
        return false;
      }
    }
    this.#restartedSinceClose.delete(turn.turnId);
    return true;
  }

  /** INV-BLOCK: a block-creating id seen twice in one invoke parks; else records it. */
  #dupBlock(id: string): boolean {
    if (this.#invokeBlockIds.has(id)) {
      this.#resync = true;
      return true;
    }
    this.#invokeBlockIds.add(id);
    return false;
  }

  #resolveTurnId(turnId: string | undefined): string | undefined {
    if (turnId !== undefined) return turnId;
    // §4 per-turn routing / INV-OWNER (draft.5): an omitted turnId
    // resolves to the sole OPEN turn, never to a closed one (through draft.4
    // this counted records, so a lone closed turn or a stub could be picked).
    return this.#soleOpenTurn();
  }

  /**
   * The sole OPEN turn (§4 per-turn routing, INV-OWNER): one the reducer has seen
   * opened (or holds a record for) that is not closed. Undefined when none or
   * several are open.
   */
  #soleOpenTurn(): string | undefined {
    let found: string | undefined;
    for (const turnId of new Set([...this.#seenOpened.keys(), ...this.#turns.keys()])) {
      if (this.#isClosedTurn(turnId)) continue;
      if (found !== undefined) return undefined;
      found = turnId;
    }
    return found;
  }

  /** A turn's known thread: its record's, else the one it was seen opened on. */
  #threadOfTurn(turnId: string): string | undefined {
    if (this.#heldNested.has(turnId)) return undefined;
    return this.#turns.get(turnId)?.threadId ?? this.#seenOpened.get(turnId);
  }

  /**
   * Release every held nested record whose parent's thread or the root thread is
   * now known onto that thread (the parent's first). Repeats until none moves, so
   * a chain of held nested turns releases in one pass.
   */
  #releaseHeldNested(): void {
    const release = (turnId: string, parentTurnId: string, threadId: string) => {
      this.#heldNested.delete(turnId);
      this.#adoptHeld(turnId, threadId, parentTurnId);
      this.#seenOpened.set(turnId, threadId);
    };
    let moved = true;
    while (moved && this.#heldNested.size > 0) {
      moved = false;
      for (const [turnId, parentTurnId] of [...this.#heldNested]) {
        const threadId = this.#threadOfTurn(parentTurnId);
        if (threadId === undefined) continue;
        release(turnId, parentTurnId, threadId);
        moved = true;
      }
      if (moved || this.#rootThread === undefined) continue;
      let heads = [...this.#heldNested].filter(([, p]) => !this.#heldNested.has(p));
      if (heads.length === 0) heads = [...this.#heldNested].slice(0, 1);
      for (const [turnId, parentTurnId] of heads) {
        release(turnId, parentTurnId, this.#rootThread);
        moved = true;
      }
    }
  }

  /**
   * Where a record event lands (draft.5 INV-OWNER). A named turn with a
   * record lands on it; one whose thread is known gets a new record on that
   * thread; one whose thread is not known yet is held (a record result() omits),
   * or, past the implementation bound, parks the fold. A turnId-less record
   * event lands on the sole open turn's record, else its owner is unresolvable
   * and the fold parks.
   */
  #landingRecord(turnId: string | undefined, displayRequired = false): AgTurnRecord | undefined {
    if (turnId === undefined) {
      turnId = this.#soleOpenTurn();
      if (turnId === undefined) { this.#resync = true; return undefined; }
    }
    const existing = this.#turns.get(turnId);
    if (existing !== undefined) return existing;
    const threadId = this.#seenOpened.get(turnId);
    if (threadId !== undefined) return this.#seenTurnRecord(turnId);
    let held = this.#held.get(turnId);
    // The bound counts display.required landings and the other five apart (#held).
    const newTurn = held === undefined || (displayRequired ? held.dr === 0 : held.landings === 0);
    const heldTurns = newTurn ? [...this.#held.values()].filter((h) => (displayRequired ? h.dr : h.landings) > 0).length : 0;
    const heldLandings = displayRequired ? this.#heldDrLandings : this.#heldLandings;
    if ((newTurn && heldTurns >= HELD_TURNS_CAP) || heldLandings >= HELD_LANDINGS_CAP) {
      this.#resync = true; // degrade loudly past the bound
      return undefined;
    }
    if (held === undefined) {
      // threadId is set on adoption; a held record is never emitted.
      held = { record: { turnId, threadId: "" }, landings: 0, dr: 0 };
      this.#held.set(turnId, held);
    }
    if (displayRequired) {
      held.dr++;
      this.#heldDrLandings++;
    } else {
      held.landings++;
      this.#heldLandings++;
    }
    return held.record;
  }

  /**
   * Move the record held for `turnId` into #turns on the thread that is
   * now known, with `parentTurnId` when a subagent.start opened it. Returns the
   * adopted record, or undefined when nothing was held for the turn.
   */
  #adoptHeld(turnId: string, threadId: string, parentTurnId?: string): AgTurnRecord | undefined {
    const held = this.#held.get(turnId);
    if (held === undefined) return undefined;
    this.#held.delete(turnId);
    this.#heldNested.delete(turnId);
    this.#heldLandings -= held.landings;
    this.#heldDrLandings -= held.dr;
    const { turnId: _turnId, threadId: _placeholder, ...landings } = held.record;
    const record: AgTurnRecord = {
      turnId,
      ...(parentTurnId !== undefined ? { parentTurnId } : {}),
      threadId,
      ...landings,
    };
    this.#turns.set(turnId, record);
    return record;
  }

  /**
   * INV-OWNER: the record a terminal for a SEEN turn folds onto — the existing one,
   * else one created on the thread the fold saw the turn opened on. With no
   * thread known it returns undefined and the terminal folds onto no record.
   * No other turn's thread is borrowed (that could adopt a subagent's parent
   * label as a threadId), and an INV-OWNER path never writes a threadId equal to its
   * turnId.
   */
  #seenTurnRecord(turnId: string): AgTurnRecord | undefined {
    const existing = this.#turns.get(turnId);
    if (existing !== undefined) return existing;
    const threadId = this.#seenOpened.get(turnId);
    if (threadId === undefined) {
      // A nested turn whose record is held: a terminal lands on that record (INV-OWNER).
      return this.#heldNested.has(turnId) ? this.#held.get(turnId)?.record : undefined;
    }
    const adopted = this.#adoptHeld(turnId, threadId);
    if (adopted !== undefined) return adopted;
    const record: AgTurnRecord = { turnId, threadId };
    this.#turns.set(turnId, record);
    return record;
  }

  /**
   * Materialize the current fold state as a DEFENSIVE DEEP COPY.
   * Each call returns fresh arrays and objects — holding a snapshot
   * is safe across subsequent push() calls. A typed built-in a host placed
   * in a pushed event (a Date, Map, Set, RegExp, Error, ArrayBuffer, typed
   * array, a boxed primitive; no AgJSON value holds one) is not copied: the
   * fold and every result() share that object with the host's event.
   */
  result(): AgReduceResult {
    return {
      messages: this.#messages.size
        ? cloneValue([...this.#messages.values()])
        : [],
      artifacts: this.#artifacts.size
        ? cloneValue([...this.#artifacts.values()])
        : [],
      memory: this.#memory.size
        ? cloneValue([...this.#memory.values()])
        : [],
      turns: this.#turns.size
        ? cloneValue([...this.#turns.values()])
        : [],
      ...(this.#state !== undefined
        ? { state: cloneValue(this.#state) }
        : {}),
      ...(this.#inputs.size > 0 ? { inputs: cloneValue([...this.#inputs.values()]) } : {}),
      ...(this.#lateResults.size > 0 ? { lateResults: cloneValue([...this.#lateResults.values()]) } : {}),
    };
  }

  /**
   * The questions that a run asks while it goes on (`duringRun`), in the order
   * they came. Show them beside those of a paused turn: {@link result} doesn't
   * hold them, because they are not a part of the stored conversation.
   *
   * A question leaves the list when its call has a final result, when its turn
   * ends, or when the host's reports on its turn's inputs, each one that came
   * after the question, no longer name it. If the turn ends as
   * paused and names it, it stands in that turn's `asks` from the same event on.
   *
   * After a snapshot it keeps a question while the turn is open there and the call
   * has no final result. That is how this package does it, not a rule of the text.
   *
   * A reader that joins later doesn't have the questions asked before. Without
   * a report nothing says that a question has been answered until its call has
   * a result: remember on the client what the person answered.
   *
   * @beta
   */
  get liveAsks(): AgLiveAsk[] {
    return cloneValue([...this.#liveAsks.values()]);
  }

  /**
   * True when an event is missing or could not be applied. The fold then takes
   * only snapshots; {@link resync} says which it waits for.
   */
  get needsResync(): boolean {
    return this.#resync || this.#stateWaits;
  }

  /**
   * What the fold waits for. `messages`: it stands still until a `messages.snapshot`; ask for one, and in a conversation
   * with shared state for a `state.snapshot` after it. `state`: the messages go on, but the shared state is not current
   * until a `state.snapshot`. After a gap a fold that holds shared state waits for both.
   */
  get resync(): { messages: boolean; state: boolean } {
    return { messages: this.#resync, state: this.#stateWaits };
  }

  /**
   * The places from which the fold lacks something, because the reader's
   * version could not read it. `needsResync` says nothing of it, and a reload
   * from the same server brings the same. While it holds an entry, don't store
   * the fold in place of what was received, and don't send it as a snapshot.
   */
  get omissions(): readonly AgOmission[] {
    return this.#omissions.list();
  }
}

/**
 * Batch fold. Returns the folded result AND the resync signal — a parked fold
 * is never a silent truncation (INV-SEQ: "a conformant reducer MUST
 * expose its resync condition to the caller").
 */
export function reduce(events: AgEvent[]): { result: AgReduceResult; needsResync: boolean; resync: { messages: boolean; state: boolean }; omissions: readonly AgOmission[] } {
  const r = new Reducer();
  for (const ev of events) {
    r.push(ev);
  }
  return { result: r.result(), needsResync: r.needsResync, resync: r.resync, omissions: r.omissions };
}

/** An absent `resultMessageId` is a key of its own. */
const lateKey = ({ toolCallId, resultMessageId }: AgLateResult): string => JSON.stringify([toolCallId, resultMessageId ?? null]);
