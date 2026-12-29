/**
 * Consumer-ingestion posture (SPEC §0.2 / §12).
 *
 * A consumer validating incoming events MUST parse-known-else-skip and pass
 * unknown fields through, so additive-minor spec revisions survive. This is
 * DISTINCT from producer conformance (`AgEvent.parse`), which rejects anything
 * outside the schema.
 *
 * Field-passthrough scope: unknown fields are preserved verbatim at EVERY
 * depth (SPEC.md:27 does not limit "untouched" to the top level). After a
 * successful `AgEvent.safeParse`, the returned event is an own-property deep
 * copy of the RAW input, not zod's validated output, which strips unknown
 * nested keys. The copy carries the same keys and values as the validated
 * value only because no schema in agjson.ts rewrites values (no transform/
 * default/coerce/catch/pipe/preprocess); ingest.test.ts guards that. It is
 * NOT byte-identical to it: nested objects keep the PRODUCER's key order,
 * where zod's output (and so 0.6.4's ingest) used the schema's. Over the
 * 0.6.5 corpus that reordered 64 of 1,103 events, all inside `usage`.
 *
 * One exception, at every depth: a key named `__proto__` is dropped, never
 * copied. A consumer must not let wire data select the prototype of any object
 * it materialises (JSON.parse keeps such a key as an own property, and
 * assigning it would run Object.prototype's setter).
 *
 * Forward-compatible ingest (draft.4 §0.2, workspace#20 stage 2). Every input
 * lands in exactly one of four places:
 *  - a WELL-FORMED ENVELOPE (a JSON object whose `type` is a string and whose
 *    `seq` is a finite number) that validates → the event, as above;
 *  - a `messages.snapshot` or a `tool.done` that fails only in records of its
 *    arrays, in `parts` of its artifacts or in elements of its `content` → the
 *    event without those, read as record.ts reads a stored record. What was left
 *    out is reported by `omittedFrom(event)` and through `onOmit`. A snapshot
 *    with messages of which none can be read is the next case;
 *  - any other well-formed envelope that does NOT validate (an undefined type, an
 *    unknown enum value or block, a malformed known type) → IN PLACE, the
 *    stub `{type: "ext.agjson.ignored", seq, ignoredType, raw}`. It is a
 *    typed ext event: it never folds, but a Reducer counts its `seq` slot,
 *    so an ignored event can no longer open a false gap. `raw` is the
 *    original frame (same copy rules) and is LIVE-ONLY: never persist it.
 *    An envelope holding a node deeper than AG_EVENT_MAX_DEPTH becomes the
 *    same stub without being parsed, since the schema parse's recursion
 *    would overflow on it; its `raw` is the frame as toJsonValueSafe
 *    renders it, cut off at JSON_SAFE_MAX_DEPTH, so the stub itself stays
 *    within the bound;
 *  - anything else (not an object, a non-string `type`, a missing or
 *    non-number `seq`) → not an event and occupies no slot: returns
 *    undefined and is reported through the optional `onReject` callback.
 * ingestAgEvent/ingestAgEvents never throw, even if `onReject` does.
 */
import { AgEvent, type JsonValue } from "./agjson.js";
import { copyJson } from "./copy-json.js";
import { exceedsDepth } from "./depth.js";
import { setOmitted, setUnread } from "./omitted.js";
import { type AgRecordReport, readBlocks, readStoredAgMemoryRecords, readStoredAgMessages, withMember } from "./record.js";
import { AG_EVENT_MAX_DEPTH, JSON_SAFE_MAX_DEPTH_MARK, toJsonValueSafe } from "./wire.js";

/** Why an input is not a well-formed envelope (draft.4 §0.2). */
export type AgIngestRejectReason = "not-object" | "type-not-string" | "seq-not-number";

/** A non-envelope input, reported through `IngestOptions.onReject`. */
export interface AgIngestReject {
  input: JsonValue;
  reason: AgIngestRejectReason;
}

export interface IngestOptions {
  /** Called once per non-envelope input. It occupies no seq slot. A throw is swallowed. */
  onReject?: (reject: AgIngestReject) => void;
  /** Called once for an event that is folded without some of its records or blocks, with what {@link omittedFrom}
   *  gives. A throw is swallowed. */
  onOmit?: (event: AgEvent, omitted: readonly AgRecordReport[]) => void;
}

/** The in-place report for an ignored well-formed envelope. `raw` is live-only. */
export interface AgIgnoredEvent {
  type: "ext.agjson.ignored";
  seq: number;
  ignoredType: string;
  raw: JsonValue;
}

/** The members an envelope needs, read once, or why `v` is none. A value that
 *  throws when it is read is no JSON object. */
function readEnvelope(v: JsonValue): { type: string; seq: number } | AgIngestRejectReason {
  try {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return "not-object";
    const type = v["type"];
    if (typeof type !== "string") return "type-not-string";
    const seq = v["seq"];
    if (typeof seq !== "number" || !Number.isFinite(seq)) return "seq-not-number";
    return { type, seq };
  } catch {
    return "not-object";
  }
}

/**
 * Whether `v` validates as an AgEvent. A throw from the parse (a getter, a
 * schema recursing past the call stack) is a failure like any other, so the
 * envelope becomes the stub in its slot and ingest keeps its never-throw
 * contract.
 */
function validates(v: JsonValue): boolean {
  try {
    const s = AgEvent as unknown as { validate?: (x: unknown) => boolean };
    return typeof s.validate === "function" ? s.validate(v) : AgEvent.safeParse(v).success;
  } catch {
    return false;
  }
}

type Members = { [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Members => typeof v === "object" && v !== null && !Array.isArray(v);

/** A failing `messages.snapshot` or `tool.done` without what can't be read in it, or undefined where the whole event
 *  fails. */
function readInParts(v: Members, type: string): { event: Members; omitted: AgRecordReport[] } | undefined {
  if (type === "tool.done") {
    const content = v["content"];
    if (!Array.isArray(content) || !validates({ ...v, content: [] })) return undefined;
    const read = readBlocks(content, ["content"]);
    return { event: withMember(v, "content", read.value), omitted: read.reports };
  }
  if (type !== "messages.snapshot") return undefined;
  const { messages, memory, artifacts } = v;
  const omitted: AgRecordReport[] = [];
  let event = v;
  const shell: Members = { ...v }; // the rest of the event, whose arrays are read one by one
  const put = (name: string, value: readonly unknown[], empty: JsonValue): void => {
    event = withMember(event, name, value as JsonValue);
    shell[name] = empty;
  };
  const read = (name: string, { value, reports }: { value: readonly unknown[]; reports: readonly AgRecordReport[] }): void => {
    for (const one of reports) omitted.push({ ...one, path: [name, ...one.path] });
    put(name, value, []);
  };
  if (Array.isArray(messages)) {
    const found = readStoredAgMessages(messages);
    if (messages.length > 0 && found.value.length === 0) return undefined; // nothing readable: nothing is folded
    read("messages", found);
  }
  if (Array.isArray(memory)) read("memory", readStoredAgMemoryRecords(memory));
  if (Array.isArray(artifacts)) {
    const kept = artifacts.map((artifact, i): JsonValue => {
      if (!isObject(artifact) || !Array.isArray(artifact["parts"])) return artifact;
      const parts = readBlocks(artifact["parts"], ["artifacts", i, "parts"]);
      for (const one of parts.reports) omitted.push(one);
      return withMember(artifact, "parts", parts.value);
    });
    put("artifacts", kept, kept.map((one) => (isObject(one) && Array.isArray(one["parts"]) ? { ...one, parts: [] } : one)));
  }
  return validates(shell) ? { event, omitted } : undefined;
}

export function ingestAgEvent(v: JsonValue, opts?: IngestOptions): AgEvent | undefined {
  const envelope = readEnvelope(v);
  if (typeof envelope === "string") {
    try {
      opts?.onReject?.({ input: v, reason: envelope });
    } catch {
      // never-throw contract: a host callback bug must not break ingest
    }
    return undefined;
  }
  const tooDeep = exceedsDepth(v, AG_EVENT_MAX_DEPTH);
  if (!tooDeep && validates(v)) {
    try {
      return copyJson(v) as unknown as AgEvent;
    } catch {
      // It threw when it was read again: the stub takes its slot.
    }
  }
  if (!tooDeep) {
    let read: ReturnType<typeof readInParts>;
    try {
      read = readInParts(v as Members, envelope.type);
    } catch {
      // It threw while it was read: the stub takes its slot.
    }
    if (read !== undefined && read.omitted.length > 0) {
      const event = read.event as unknown as AgEvent;
      setOmitted(event, read.omitted);
      try {
        opts?.onOmit?.(event, read.omitted);
      } catch {
        // never-throw contract, as for onReject
      }
      return event;
    }
  }
  // toJsonValueSafe recurses once per level up to its cut-off, so under a deep
  // enough host stack even the cut-off copy can throw; the stub then carries
  // the depth mark as its raw and still takes the event's slot.
  let raw: JsonValue;
  try {
    raw = copyJson(tooDeep ? toJsonValueSafe(v) : v);
  } catch {
    raw = JSON_SAFE_MAX_DEPTH_MARK;
  }
  const stub: AgIgnoredEvent = {
    type: "ext.agjson.ignored",
    seq: envelope.seq,
    ignoredType: envelope.type,
    raw,
  };
  const event = stub as unknown as AgEvent;
  setUnread(event, envelope.type);
  return event;
}

export function ingestAgEvents(vs: JsonValue[], opts?: IngestOptions): AgEvent[] {
  const out: AgEvent[] = [];
  for (const v of vs) {
    const e = ingestAgEvent(v, opts);
    if (e !== undefined) out.push(e);
  }
  return out;
}
