/**
 * added-text.ts: Claude Code writes some messages itself, in the user's place
 * and for the model. A client learns that one came. Its text is not the
 * client's, so it stays on the server.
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

/** `v`, or where it is such a message, what stays of it. A list is read message by message. */
function shown(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(shown);
  if (!isObject(v)) return v;
  const message = v["message"];
  if (!isMarked(v) && !(isObject(message) && isMarked(message))) return v;
  return {
    ...Object.fromEntries(Object.entries(v).filter(([name, value]) => KEPT.includes(name) && (value === null || isPlain(value)))),
    isSynthetic: true,
    ...(v["isReplay"] === true ? { isReplay: true } : {}),
    ...(isObject(message) ? { message: { role: "user" } } : {}),
  };
}

/**
 * Takes the text of such a message out of the events that carry a whole one, whether the
 * package could read it or not. This is the last step before the events leave the package,
 * so no other place has to think of it. The events were made anew for this push.
 */
export function withoutAddedText(events: AgEvent[]): AgEvent[] {
  for (const e of events) {
    const name = e.type === "ext.anthropic.frame" ? "frame" : e.type === "ext.anthropic.unparsed" ? "native" : undefined;
    const whole: JsonValue | undefined = name === undefined ? undefined : Reflect.get(e, name);
    if (name === undefined || whole === undefined) continue;
    const rest = shown(whole);
    if (rest === whole) continue;
    Reflect.set(e, name, rest);
    const kind: unknown = Reflect.get(e, "kind");
    if (kind !== undefined && !isPlain(kind)) Reflect.set(e, "kind", "unknown");
  }
  return events;
}
