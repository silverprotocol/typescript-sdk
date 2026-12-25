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
  return isObject(event) && typeof aborted === "boolean" ? { event, aborted } : undefined;
}

/** The framework's own events in a Pi cassette: what the census and the tool check read. */
export function piEvents(lines: readonly JsonValue[]): JsonValue[] {
  return lines.flatMap((line) => readPiRecord(line)?.event ?? []);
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
