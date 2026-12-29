/**
 * atomic-push.ts — per-native atomicity for a Normalizer (the no-throw guard
 * ruling, 2026-09-24, binding: option B).
 *
 * A Normalizer MUST NOT throw out of push() (SPEC.md §8.0). When handling
 * one native throws anyway, the events it had already produced must be
 * discarded WITHOUT consuming seq (INV-SEQ), and no turn, message or block it
 * half-opened may survive. The assembler stamps seq at emit and the facet
 * holds its own state, so the wrapper restores both by construction: it
 * rebuilds the inner Normalizer from its factory and re-drives every native it
 * accepted so far, output dropped. That relies on facets being deterministic
 * (no clock, no randomness inside the factory; capture a random id stem OUTSIDE
 * `createInner`).
 *
 * A facet whose live natives are class instances it recognizes by class
 * (e.g. an Error it tests with `instanceof`, which any JSON-shaped copy
 * loses) should not normalize at entry, and cannot journal a faithful copy.
 * It can use StreamAssembler.checkpoint()/rollback() plus its own state
 * snapshot instead (the vercel-ai facet does).
 */
import type { AgEvent, JsonValue } from "./agjson.js";
import { UnsupportedOptionError } from "./failure.js";
import { KEPT, Remembered } from "./remembered.js";
import type { Normalizer } from "./stream-assembler.js";
import { ownIfJsonValue, ownJsonValue } from "./own-copy.js";

/**
 * The constant `message` of the guard's core `error` event.
 *
 * @beta
 */
export const NORMALIZER_ERROR_MESSAGE = "normalizer error";

/** The guard's `code`: the thrown value's constructor NAME only, never its
 *  message (a SyntaxError quotes its input) and never the native.
 *
 * @beta
 */
export function normalizerErrorCode(err: unknown): string {
  try {
    if (err instanceof Error) return err.constructor.name || "Error";
  } catch {
    return "Error";
  }
  return "NonError";
}

/**
 * Options for {@link withAtomicPush}.
 *
 * @beta
 */
export interface AtomicPushOptions {
  /** Run {@link toJsonValueSafe} on each native before the inner push (default
   *  true). With it the inner is handed a JSON deep copy of the native, taken
   *  before the inner sees it, and the journal keeps that same copy: a host
   *  mutating a pushed native later changes neither an emitted event nor a
   *  rebuild. With `false` a native that is already plain JSON is still
   *  copied the same way; any other native (a class instance, a Date, a
   *  cycle) is handed over and journaled BY REFERENCE, so the caller must pass
   *  values it owns and never mutate one after pushing it. */
  normalize?: boolean;
  /** `false`: what the inner gets of an `Error` instance has no message (see
   *  {@link toJsonValueSafe}). Default true: the message without known forms of
   *  keys. */
  errorMessages?: boolean;
  /** How many faults a run survives after its journal has reached its limit (default 2, at most 16). Each one costs, from
   *  the limit on, the work and the state of one more inner. */
  spares?: number;
  /** What a rebuild has to know of a native that went through (default: all of
   *  it). The journal keeps what this returns, up to its limit.
   *  A rebuild drops its output, so large content that no later event is
   *  compared with (sound, for example) can be left out. The rebuilt inner
   *  must emit for every later native exactly what it would have emitted.
   *  It gets a copy of its own (a non-JSON native under `normalize: false` is
   *  handed over as it is). If it throws, the whole native is kept. */
  remember?: (native: unknown) => unknown;
}

/**
 * What an inner of {@link withAtomicPush} is at the moment. It changes: a spare that takes over is the working one from
 * then on.
 *
 * @beta
 */
export interface InnerRole {
  /** Its events reach the consumer. False for a spare, and while an inner is driven through what happened before. */
  readonly working: boolean;
}

/** The most natives that the journal keeps. */
const JOURNAL_NATIVES = 5_000;
/** The most it keeps of them, in characters as JSON, roughly. An ordinary run with some pictures stays far below it: past
 *  the limit a run survives only as many faults as there are spares. */
const JOURNAL_SIZE = 20_000_000;
/** How many natives of the journal each spare is driven through with one push. */
const FILL_PER_PUSH = 8;

/** The length of a value as JSON, roughly; it stops counting at `most`. */
function sizeOf(value: unknown, most: number): number {
  let size = 0;
  const open: unknown[] = [value];
  while (open.length > 0 && size < most) {
    const v = open.pop();
    size += typeof v === "string" ? v.length + 2 : 8;
    if (typeof v === "object" && v !== null) {
      for (const key of Object.keys(v)) {
        if (!Array.isArray(v)) size += key.length;
        open.push((v as Record<string, unknown>)[key]);
      }
    }
  }
  return size;
}

/** Stands in the journal where the stream was flushed. No native is this object. */
const FLUSH: unique symbol = Symbol("flush");
const step = (inner: Normalizer, native: unknown): unknown => (native === FLUSH ? inner.flush() : inner.push(native));

/**
 * Wrap a Normalizer factory so each push() (and flush()) is atomic:
 * - Success: the inner's events are returned (by reference; unchanged until a
 *   throw has happened), and the native's copy joins the journal. The inner
 *   is pushed that copy, never the host's object, so no emitted event shares
 *   an object with the native the host passed in (except a non-JSON native
 *   under `normalize: false`; see {@link AtomicPushOptions}).
 * - Throw: the partial batch is discarded, the inner is rebuilt and re-driven
 *   from the journal with its output dropped (a throw during that re-drive is
 *   caught too), and ONE core `error {message: "normalizer error", code}`
 *   takes the next seq. Its `turnId` is the owner that StreamAssembler.emit()
 *   would give it (INV-OWNER): the last opened of the turns still open, and
 *   after the last one closed, still that turn; before any turn there is none.
 *   From then on every inner event is
 *   renumbered by +1 per error emitted, so seq stays ascending and gap-free
 *   and no seq repeats.
 * - flush() throwing: inner.flush() is NOT retried (so it cannot throw a
 *   second time). The wrapper emits the same `error`, then
 *   synthesizes the INV-FLUSH closes from its own tracker of what the
 *   consumer has seen open: a message.end for each open message, then
 *   turn.abort{stream-truncated} for each open turn, innermost first.
 *   Nothing follows after that: a later push() or flush() gives no event.
 *
 * Costs, by design:
 * - Memory: the journal keeps the COPY each accepted native was
 *   pushed as (a JSON deep copy when normalizing, never the host's reference;
 *   the inner and the journal share it, and a facet never mutates its input),
 *   up to {@link JOURNAL_NATIVES} natives or about {@link JOURNAL_SIZE} characters.
 *   A long session with sound or large results
 *   should pass {@link AtomicPushOptions}'s `remember`.
 *   The copy shares its texts with the native. A short text that the host cut out of a huge one can keep the huge one in
 *   memory as long as the journal or a stored event has it; one that came from `JSON.parse` stands by itself.
 * - Time: O(bad × prefix). Each throw re-drives the invoke so far, output
 *   dropped. Nothing is paid when nothing throws, beyond the copy.
 *
 * Past the limit (a voice session that lasts for hours) the journal can't grow
 * on, and a rebuild from only its end would count ids and seq anew. So spare
 * inners are driven through the journal, some natives with each push, and then
 * the journal is dropped. From there each accepted native goes to the spares
 * too, and at a throw a spare takes over: it never saw the bad native. When a
 * native throws and no spare is left, the stream ends: the `error`, the closes
 * of flush() with the reason `normalizer-stopped`, since it is the package that
 * stops and not the framework, and nothing more. An inner whose state may hold half of a native
 * would go on with events that only look valid.
 *
 * Filling the spares takes one push for each 7 natives of the journal, so some
 * 700 pushes, each a little slower than usual; then a push costs as much as one
 * for each inner.
 *
 * `createInner` is called for a rebuild and for the spares too, so a callback of
 * the host would hear everything several times. It gets an {@link InnerRole}: an
 * inner calls out only while `working` is true.
 *
 * @beta
 */
export function withAtomicPush(createInner: (role: InnerRole) => Normalizer, opts: AtomicPushOptions = {}): Normalizer {
  const normalize = opts.normalize ?? true;
  interface Inner extends Normalizer {
    role: { working: boolean };
  }
  const make = (working: boolean): Inner => {
    const role = { working };
    const made = createInner(role);
    return { role, push: (native) => made.push(native), flush: () => made.flush() };
  };
  let inner = make(true);
  // The natives, and FLUSH where the stream was flushed: a package can take something after that, such as a question that the
  // app reports while no run is going, and a rebuilt inner has to know that its turns are closed.
  let journal: unknown[] = [];
  let justFlushed = false;
  let journalSize = 0;
  // Undefined while the journal is within its limit. `driven`: how many natives of the journal the spares have seen;
  // undefined once they have seen them all and the journal is gone.
  let spares: { inners: Inner[]; driven: number | undefined } | undefined;
  let ended = false;
  const spareCount = opts.spares ?? 2;
  if (!Number.isInteger(spareCount) || spareCount < 0 || spareCount > 16) throw new UnsupportedOptionError("spares", "a whole number from 0 to 16");
  let offset = 0; // errors emitted so far = the seq shift applied to inner output
  let lastSeq = -1; // the last seq returned to the caller
  // What the consumer has seen open, for flush()'s fallback INV-FLUSH close.
  const openMessages = new Map<string, true>();
  const openTurns = new Set<string>();

  // The guard error's owner (INV-OWNER), as StreamAssembler finds it: the last opened of the turns still open, and while
  // none is open, the one that was last-opened before. Replayed from the events that the consumer has seen.
  const closedTurns = new Remembered<true>(KEPT);
  let lastOpened: string | undefined;
  const ownerTurn = (): string | undefined => [...openTurns].at(-1) ?? lastOpened;
  const close = (turnId: string): void => {
    if (openTurns.size === 1 && openTurns.has(turnId)) lastOpened = turnId;
    openTurns.delete(turnId);
    closedTurns.set(turnId, true);
  };

  const track = (ev: AgEvent): void => {
    const turnId = (ev as { turnId?: string }).turnId;
    const id = (ev as { id?: string }).id;
    switch (ev.type) {
      case "message.start":
        if (id !== undefined) openMessages.set(id, true);
        break;
      case "message.end":
        if (id !== undefined) openMessages.delete(id);
        break;
      case "turn.start":
      case "subagent.start":
        // A turn that is closed stays closed: such a start only adds to its record.
        if (turnId !== undefined && closedTurns.get(turnId) === undefined) openTurns.add(turnId);
        break;
      case "turn.done":
      case "turn.error":
      case "turn.abort": {
        const closed = turnId ?? ownerTurn();
        if (closed !== undefined) close(closed);
        break;
      }
      case "subagent.done":
        if (turnId !== undefined) close(turnId);
        break;
      default:
        break;
    }
  };

  const deliver = (evs: AgEvent[]): AgEvent[] => {
    const out = offset === 0 ? evs : evs.map((ev): AgEvent => ({ ...ev, seq: ev.seq + offset }));
    for (const ev of out) {
      lastSeq = ev.seq;
      track(ev);
    }
    return out;
  };

  const remember = (native: unknown): unknown => {
    if (opts.remember === undefined) return native;
    try {
      return opts.remember(ownIfJsonValue(native));
    } catch {
      return native;
    }
  };

  /** One native, or as many of the journal as belong to one push, for the spares. Their events are dropped. */
  const driveSpares = (natives: readonly unknown[]): void => {
    if (spares === undefined) return;
    spares.inners = spares.inners.filter((spare) => {
      try {
        for (const n of natives) step(spare, n);
        return true;
      } catch {
        return false; // the working inner took it, so this one is no true copy
      }
    });
  };

  const accepted = (native: unknown): void => {
    if (spares !== undefined && spares.driven === undefined) return driveSpares([native]);
    journal.push(native);
    try {
      journalSize += sizeOf(native, JOURNAL_SIZE);
    } catch {
      // A value by reference (`normalize: false`) with a getter that throws. The number of natives still limits it.
    }
    if (spares === undefined) {
      if (journal.length < JOURNAL_NATIVES && journalSize < JOURNAL_SIZE) return;
      spares = { inners: Array.from({ length: spareCount }, () => make(false)), driven: 0 };
    }
    const from = spares.driven ?? 0;
    const to = Math.min(from + FILL_PER_PUSH, journal.length);
    driveSpares(journal.slice(from, to));
    // What all of them have seen is still needed until the end: a rebuild before that starts at the first native.
    spares.driven = to;
    if (to === journal.length) {
      spares.driven = undefined;
      journal = [];
      journalSize = 0;
    }
  };

  /** False: there is nothing left to go on with. */
  const rebuild = (): boolean => {
    if (spares !== undefined && spares.driven === undefined) {
      const spare = spares.inners.shift();
      if (spare === undefined) return false;
      inner = spare;
      inner.role.working = true;
      return true;
    }
    try {
      inner = make(false);
      for (const n of journal) step(inner, n);
    } catch {
      // Double fault: keep the partly rebuilt inner; the error is still emitted.
    }
    inner.role.working = true;
    return true;
  };

  /** The closes of INV-FLUSH, from what the consumer has seen open. The reason says who ended the stream: the package,
   *  which can no longer map it, or its own end. */
  const closeAll = (reason: "normalizer-stopped" | "stream-truncated"): AgEvent[] => {
    const out: AgEvent[] = [];
    for (const id of openMessages.keys()) out.push({ type: "message.end", seq: ++lastSeq, id });
    for (const turnId of [...openTurns].reverse()) out.push({ type: "turn.abort", seq: ++lastSeq, turnId, reason });
    openMessages.clear();
    openTurns.clear();
    return out;
  };

  const guardError = (err: unknown): AgEvent => {
    const turnId = ownerTurn();
    // Key order as StreamAssembler.emit() builds it ({...ev, turnId, seq}), so
    // this error serializes byte-for-byte like an assembler-emitted guard
    // error (vercel-ai's, and google-adk's in 0.6.x).
    const ev: AgEvent = {
      type: "error",
      message: NORMALIZER_ERROR_MESSAGE,
      code: normalizerErrorCode(err),
      ...(turnId !== undefined ? { turnId } : {}),
      seq: lastSeq + 1,
    };
    lastSeq = ev.seq;
    offset += 1;
    return ev;
  };

  return {
    push(native: unknown): AgEvent[] {
      if (ended) return [];
      try {
        // One copy, taken BEFORE the inner sees it: without it an event the inner
        // builds could share a node with the native, and a host mutating its
        // native after push() would change an event already delivered. The
        // journal keeps the same copy for a rebuild.
        const owned: unknown = normalize ? ownJsonValue(native, opts.errorMessages === false ? { errorMessages: false } : {}) : ownIfJsonValue(native);
        const evs = inner.push(owned);
        accepted(remember(owned));
        justFlushed = false;
        return deliver(evs);
      } catch (err) {
        if (rebuild()) return [guardError(err)];
        ended = true;
        return [guardError(err), ...closeAll("normalizer-stopped")];
      }
    },
    flush(): AgEvent[] {
      if (ended) return [];
      try {
        const evs = inner.flush();
        if (!justFlushed) accepted(FLUSH);
        justFlushed = true;
        return deliver(evs);
      } catch (err) {
        ended = true;
        return [guardError(err), ...closeAll("stream-truncated")];
      }
    },
  };
}
