/**
 * added-text.ts: Claude Code writes some messages itself, in the user's place
 * and for the model. A client learns that one came. Its text is not the
 * client's, so it stays on the server. The same holds for a summary of the
 * conversation that the API writes.
 */
import type { AgEvent, JsonValue } from "@silverprotocol/core";

/** What such a message says about itself. Everything else is left out, also a member that comes later. */
const KEPT = ["type", "subtype", "uuid", "session_id", "parent_tool_use_id", "timestamp"];
/** A kind, an id or a time. Any other text could say something. */
const PLAIN = /^[A-Za-z0-9_.:-]{1,64}$/;
const isPlain = (v: unknown): boolean => typeof v === "string" && PLAIN.test(v);
/** The SDK's mark for a message that Claude Code wrote, and the two names it has in Claude Code's own files. */
const MARKS = ["isSynthetic", "isMeta", "isCompactSummary"];

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** Any mark but a plain `false` counts. */
const isMarked = (o: Json): boolean => MARKS.some((name) => o[name] !== undefined && o[name] !== null && o[name] !== false);

/** The API's own summary: its block, the pieces of one, and a later kind of either. */
const isSummary = (o: Json): boolean => typeof o["type"] === "string" && o["type"].startsWith("compaction");

/** `v` without the text of a summary at any depth. What is sealed stays: only the API can read it. */
function withoutSummary(v: JsonValue): JsonValue {
  if (Array.isArray(v)) {
    const all = v.map(withoutSummary);
    return all.some((one, i) => one !== v[i]) ? all : v;
  }
  if (!isObject(v)) return v;
  if (isSummary(v)) {
    const sealed = v["encrypted_content"];
    return { type: isPlain(v["type"]) ? v["type"] ?? null : "compaction", ...(typeof sealed === "string" ? { encrypted_content: sealed } : {}) };
  }
  const changed = Object.entries(v).flatMap(([name, value]): [string, JsonValue][] => {
    const next = withoutSummary(value);
    return next === value ? [] : [[name, next]];
  });
  return changed.length === 0 ? v : { ...v, ...Object.fromEntries(changed) };
}

/** What the app turned on: the summaries, and what else Claude Code writes itself. */
interface Carried {
  readonly summary: boolean;
  readonly instructions: boolean;
}

/** `v`, or where it is such a message whose text was not turned on, what stays of it. A list is read message by message. */
function shown(v: JsonValue, carried: Carried, isAfterBoundary: boolean): JsonValue {
  if (Array.isArray(v)) return v.map((one) => shown(one, carried, false));
  if (!isObject(v)) return v;
  const message = v["message"];
  if (!isMarked(v) && !(isObject(message) && isMarked(message))) return carried.summary ? v : withoutSummary(v);
  if (isAfterBoundary ? carried.summary : carried.instructions) return v;
  return {
    ...Object.fromEntries(Object.entries(v).filter(([name, value]) => KEPT.includes(name) && (value === null || isPlain(value)))),
    isSynthetic: true,
    ...(v["isReplay"] === true ? { isReplay: true } : {}),
    ...(isObject(message) ? { message: { role: "user" } } : {}),
  };
}

/**
 * Says of each native, in the order of the run, whether it is Claude Code's own summary if it has
 * the mark. In the main conversation that is the first message after the SDK's `compact_boundary`.
 * A subagent's summary has no such sign, and how a text begins is none.
 */
export function createBoundaryReader(): (native: unknown) => boolean {
  let isAfter = false;
  const read = (native: unknown): boolean => {
    if (typeof native !== "object" || native === null) return false;
    const type: unknown = Reflect.get(native, "type");
    if (type === "system" && Reflect.get(native, "subtype") === "compact_boundary") {
      isAfter = true;
      return false;
    }
    const parent: unknown = Reflect.get(native, "parent_tool_use_id");
    if ((type !== "user" && type !== "assistant" && type !== "result") || (parent !== undefined && parent !== null)) return false;
    const was = isAfter;
    isAfter = false;
    return was && type === "user";
  };
  return (native) => {
    try {
      return read(native);
    } catch {
      return false; // an object of the app's that cannot be read; the package has said so already
    }
  };
}

/**
 * Takes the text of such a message out of the events that carry a whole one, whether the
 * package could read it or not. This is the last step before the events leave the package,
 * so no other place has to think of it. The events were made anew for this push.
 */
export function withoutAddedText(events: AgEvent[], carried: Carried, isAfterBoundary: boolean): AgEvent[] {
  for (const e of events) {
    if (e.type === "content.block") {
      if (carried.summary) continue;
      const block: unknown = Reflect.get(e, "block");
      if (!isObject(block)) continue;
      if (block["type"] === "compaction") Reflect.deleteProperty(block, "text");
      // A kind that the package has no block for.
      if (block["type"] === "provider-raw" && block["raw"] !== undefined) Reflect.set(block, "raw", withoutSummary(block["raw"]));
      continue;
    }
    const name = e.type === "ext.anthropic.frame" ? "frame" : e.type === "ext.anthropic.unparsed" ? "native" : undefined;
    const whole: JsonValue | undefined = name === undefined ? undefined : Reflect.get(e, name);
    if (name === undefined || whole === undefined) continue;
    const rest = shown(whole, carried, isAfterBoundary);
    if (rest === whole) continue;
    Reflect.set(e, name, rest);
    const kind: unknown = Reflect.get(e, "kind");
    if (kind !== undefined && !isPlain(kind)) Reflect.set(e, "kind", "unknown");
  }
  return events;
}
