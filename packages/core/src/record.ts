/**
 * record.ts — lenient readers for STORED records (draft.4 §0.2: a stored
 * record omits an unreadable element and reports it; an input is rejected).
 *
 * §0.2's consumer posture also binds a reader of a stored `AgMessage` or
 * `AgMemoryRecord` it did not receive inside an event. These readers
 * implement it:
 *
 * - A stored `AgMessage` is materialized only when its `id` is a string, its
 *   `role` an `AgRole`, its `content` an array and its other defined fields
 *   valid. Otherwise there is no value, and ONE report carries the whole record
 *   verbatim.
 * - An element of `content[]` that fails `AgBlock` at any depth (an undefined
 *   `type`, or an undefined value in a closed set inside a known block) is
 *   omitted WHOLE and reported with its place and verbatim value. One
 *   exception: a tool-result that fails only in elements of its own `content[]`
 *   is kept without those, read by this same rule at each level. The remaining
 *   elements keep their order.
 * - In an array of stored records, a record that fails is omitted and
 *   reported with its index. Nothing is ever coerced.
 * - Unknown object fields pass through untouched at every depth: every value
 *   returned is an own-property deep copy of the RAW input, never zod's output
 *   (which strips unknown keys). A key named `__proto__` is dropped at every
 *   depth (the shared copy stage-1 ingest uses). The input is never mutated.
 * - Inserting each report's `raw` at its reported place, in the order reported,
 *   reproduces the stored record or array.
 *
 * What a reader returns is a VIEW. It MUST NOT be persisted in place of the
 * stored record: a component that persists or forwards a record keeps it as
 * received.
 *
 * The arrays of a `messages.snapshot` and the `content[]` of a `tool.done` are
 * read by the same rules (ingest.ts).
 */
import { AgBlock, AgMemoryRecord, AgMessage, type JsonValue } from "./agjson.js";
import { copyJson } from "./copy-json.js";
import { AG_EVENT_DEPTH_ALLOWANCE, AG_EVENT_MAX_DEPTH, toJsonValueSafe } from "./wire.js";
import { isJsonValueWithin } from "./depth.js";

/**
 * The deepest node a stored record may hold, from its root. The fold places a
 * block's members a few levels deeper in its message than in the event that
 * carried them (a tool result's content, a tool call's input), so a record
 * the fold built from events inside AG_EVENT_MAX_DEPTH reads back within
 * this bound.
 */
const STORED_RECORD_MAX_DEPTH = AG_EVENT_MAX_DEPTH + AG_EVENT_DEPTH_ALLOWANCE;
const isStoredJson = (v: unknown): v is JsonValue => isJsonValueWithin(v, STORED_RECORD_MAX_DEPTH);
/** Whether `v` validates against `schema`; a throw from the parse is a failure, never a throw out of the reader. */
const passes = (schema: { safeParse(v: unknown): { success: boolean }; validate?: (v: unknown) => boolean }, v: unknown): boolean => {
  try {
    return typeof schema.validate === "function" ? schema.validate(v) : schema.safeParse(v).success;
  } catch {
    return false;
  }
};

/** One omitted element or record: where it was, its type when it had one, and its verbatim value. */
export interface AgRecordReport {
  /** From the value passed to the reader: `[]` for the whole record, `["content", i]` for an element, `[i]` or `[i, "content", j]` inside an array. */
  path: (string | number)[];
  /** The omitted element's `type`, when it is a string (a content element's block type). */
  ignoredType?: string;
  /** The omitted value, verbatim (an own-property copy; `__proto__` dropped). */
  raw: JsonValue;
}

/** The result of reading one stored record: a value when it was materialized, and every omission. */
export interface AgRecordRead<T> {
  value?: T;
  reports: AgRecordReport[];
}

/** The result of reading an array of stored records. */
export interface AgRecordsRead<T> {
  value: T[];
  reports: AgRecordReport[];
}

type JsonObject = { [k: string]: JsonValue };

const isObject = (v: JsonValue): v is JsonObject => v !== null && typeof v === "object" && !Array.isArray(v);

/** A value as a report can carry it: a JSON value is copied verbatim; a
 *  non-JSON one (never read from JSON storage) is made JSON-safe. */
function reportRaw(v: unknown): JsonValue {
  try {
    if (isStoredJson(v)) return copyJson(v);
  } catch {
    // It threw when it was read again: the safe form below.
  }
  return toJsonValueSafe(v);
}

/** What `read` gives, or the whole value reported when it throws while it is read, as no JSON value does. */
function orReported<T extends { reports: AgRecordReport[] }>(raw: unknown, read: () => T, unread: (reports: AgRecordReport[]) => T): T {
  try {
    return read();
  } catch {
    return unread([report([], raw)]);
  }
}

function report(path: (string | number)[], raw: unknown, ignoredType?: string): AgRecordReport {
  return { path, ...(ignoredType !== undefined ? { ignoredType } : {}), raw: reportRaw(raw) };
}

/**
 * Read one stored `AgMessage` (draft.4 §0.2). Omits and reports each
 * unreadable `content[]` element; a record that cannot be materialized has no
 * `value` and one report at path `[]`.
 */
export function readStoredAgMessage(raw: unknown): AgRecordRead<AgMessage> {
  return orReported(raw, () => readMessage(raw), (reports) => ({ reports }));
}

/**
 * The readable elements of a list of blocks, copied, and a report for each
 * other one. Each element is validated once, also when tool results are nested:
 * a tool result is checked without its `content`, which was read before.
 */
export function readBlocks(blocks: readonly JsonValue[], at: readonly (string | number)[]): { value: JsonValue[]; reports: AgRecordReport[] } {
  const value: JsonValue[] = [];
  const reports: AgRecordReport[] = [];
  blocks.forEach((block, i) => {
    const content = isObject(block) && block["type"] === "tool-result" ? block["content"] : undefined;
    if (Array.isArray(content) && passes(AgBlock, { ...(block as JsonObject), content: [] })) {
      const inner = readBlocks(content, [...at, i, "content"]);
      for (const one of inner.reports) reports.push(one);
      value.push(withMember(block as JsonObject, "content", inner.value));
    } else if (!Array.isArray(content) && passes(AgBlock, block)) value.push(copyJson(block));
    else reports.push(report([...at, i], block, isObject(block) && typeof block["type"] === "string" ? block["type"] : undefined));
  });
  return { value, reports };
}

/** A copy of `v` in its own key order, with `member` in the place of what stands there. */
export function withMember(v: JsonObject, member: string, value: JsonValue): JsonObject {
  const out: JsonObject = {};
  for (const k of Object.keys(v)) if (k !== "__proto__") out[k] = k === member ? value : copyJson(v[k]!);
  return out;
}

function readMessage(raw: unknown): AgRecordRead<AgMessage> {
  if (!isStoredJson(raw) || !isObject(raw) || !Array.isArray(raw["content"])) return { reports: [report([], raw)] };
  const { value: kept, reports } = readBlocks(raw["content"], ["content"]);
  const view = withMember(raw, "content", kept);
  // Every other defined field must be valid; else the whole record is reported. The blocks are read already.
  if (!passes(AgMessage, { ...view, content: [] })) return { reports: [report([], raw)] };
  return { value: view as unknown as AgMessage, reports };
}

/** Read an array of stored `AgMessage`s: each unreadable message or element is omitted and reported, prefixed with its index. */
export function readStoredAgMessages(raws: readonly unknown[]): AgRecordsRead<AgMessage> {
  return orReported(raws, () => readMessages(raws), (reports) => ({ value: [], reports }));
}

function readMessages(raws: readonly unknown[]): AgRecordsRead<AgMessage> {
  if (!Array.isArray(raws)) return { value: [], reports: [report([], raws)] };
  const value: AgMessage[] = [];
  const reports: AgRecordReport[] = [];
  raws.forEach((raw, i) => {
    const r = readStoredAgMessage(raw);
    if (r.value !== undefined) value.push(r.value);
    for (const rep of r.reports) reports.push({ ...rep, path: [i, ...rep.path] });
  });
  return { value, reports };
}

/** Read an array of stored `AgMemoryRecord`s: a record that fails (an undefined `scope`, a missing `value`, …) is omitted and reported at `[i]`. */
export function readStoredAgMemoryRecords(raws: readonly unknown[]): AgRecordsRead<AgMemoryRecord> {
  return orReported(raws, () => readMemoryRecords(raws), (reports) => ({ value: [], reports }));
}

function readMemoryRecords(raws: readonly unknown[]): AgRecordsRead<AgMemoryRecord> {
  if (!Array.isArray(raws)) return { value: [], reports: [report([], raws)] };
  const value: AgMemoryRecord[] = [];
  const reports: AgRecordReport[] = [];
  raws.forEach((raw, i) => {
    const kept = orReported<AgRecordRead<AgMemoryRecord>>(
      raw,
      () => (isStoredJson(raw) && isObject(raw) && passes(AgMemoryRecord, raw) ? { value: copyJson(raw) as unknown as AgMemoryRecord, reports: [] } : { reports: [report([], raw)] }),
      (r) => ({ reports: r }),
    );
    if (kept.value !== undefined) value.push(kept.value);
    for (const rep of kept.reports) reports.push({ ...rep, path: [i, ...rep.path] });
  });
  return { value, reports };
}
