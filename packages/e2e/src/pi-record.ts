/**
 * pi-record.ts — the line format of a `pi.native.json` cassette.
 *
 * Pi hands a listener two things: the event, and the run's abort signal. The
 * signal is not part of the event, and it decides how some runs close, so a
 * cassette holds both: `{ event, aborted }`. A line without that shape is a
 * host signal of the Pi facet (`{ type: "__host_ask__", … }`), kept where the
 * host pushed it. Everything that reads a Pi cassette unwraps it here.
 */
import type { AgEvent, JsonValue, Normalizer } from "@silverprotocol/core";

export type PiRecord = { event: { [k: string]: JsonValue }; aborted: boolean };

const isObject = (v: JsonValue | undefined): v is { [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);

export function readPiRecord(line: JsonValue): PiRecord | undefined {
  if (!isObject(line)) return undefined;
  const { event, aborted } = line;
  return isObject(event) && typeof aborted === "boolean" && Object.keys(line).length === 2 ? { event, aborted } : undefined;
}

/** The framework's own events in a Pi cassette: what the census and the tool check read. */
export function piEvents(lines: readonly JsonValue[]): JsonValue[] {
  return lines.flatMap((line) => readPiRecord(line)?.event ?? []);
}

const isSystem = (m: JsonValue | undefined): boolean => isObject(m) && m["role"] === "system";

/** What the user said, under its own name: a reason to leave out a field of the model's message is no reason for the user's. */
const isUser = (m: JsonValue | undefined): boolean => isObject(m) && m["role"] === "user";

/** A cancelled message's `errorMessage`, under its own name: the turn closes as an abort, which has no place for it. */
function abortTextApart(m: JsonValue): JsonValue {
  if (!isObject(m) || m["stopReason"] !== "aborted" || m["errorMessage"] === undefined) return m;
  const { errorMessage, ...rest } = m;
  return { ...rest, abortText: errorMessage };
}

/**
 * The events as the census reads them: what the facet leaves out on purpose
 * gets a path of its own here, so excusing it excuses nothing else. A system
 * message moves from `message` to `systemMessage` (and from `messages` to
 * `systemMessages`), a user message likewise to `userMessage` and `userMessages`, a cancelled message's error text to `abortText`, and the
 * empty `delta` of an update that adds no text is left out. So is the last
 * reasoning delta of a block when it is only line breaks and Pi's finished text
 * of that block lacks them: Pi took them back, so nothing is missing.
 */
export function piCensusEvents(lines: readonly JsonValue[]): JsonValue[] {
  const events = piEvents(lines);
  const takenBack = new Set<number>();
  // The reasoning block being streamed: its text, and where its last delta is.
  let block: { text: string; last: number; delta: string } | undefined;
  for (const [i, event] of events.entries()) {
    const update = isObject(event) ? event["assistantMessageEvent"] : undefined;
    if (!isObject(update)) continue;
    const { type, delta, content } = update;
    if (type === "thinking_start") block = { text: "", last: -1, delta: "" };
    if (type === "thinking_delta" && typeof delta === "string" && block !== undefined) block = { text: block.text + delta, last: i, delta };
    if (type === "thinking_end") {
      if (block !== undefined && /^\n+$/.test(block.delta) && block.text === `${String(content)}${block.delta}`) takenBack.add(block.last);
      block = undefined;
    }
  }
  return events.map((event, i) => {
    if (!isObject(event)) return event;
    const out: { [k: string]: JsonValue } = { ...event };
    const { message, messages, assistantMessageEvent: update } = event;
    if (message !== undefined && isSystem(message)) {
      delete out["message"];
      out["systemMessage"] = message;
    } else if (message !== undefined && isUser(message)) {
      delete out["message"];
      out["userMessage"] = message;
    } else if (message !== undefined) out["message"] = abortTextApart(message);
    if (Array.isArray(messages)) {
      out["messages"] = messages.filter((m) => !isSystem(m) && !isUser(m)).map(abortTextApart);
      if (messages.some(isUser)) out["userMessages"] = messages.filter(isUser);
      if (messages.some(isSystem)) out["systemMessages"] = messages.filter(isSystem);
    }
    if (isObject(update) && (update["delta"] === "" || takenBack.has(i))) {
      const { delta: _omitted, ...rest } = update;
      out["assistantMessageEvent"] = rest;
    }
    return out;
  });
}

interface PiPush extends Normalizer {
  push(native: unknown, signal?: { readonly aborted: boolean }): AgEvent[];
}

/** A normalizer over cassette lines: each event is pushed with the signal state recorded beside it. */
export function overPiRecords(inner: PiPush): Normalizer {
  return {
    push(line: unknown): AgEvent[] {
      const record = readPiRecord(line as JsonValue);
      return record === undefined ? inner.push(line) : inner.push(record.event, { aborted: record.aborted });
    },
    flush: () => inner.flush(),
  };
}
