/** Many long texts in one event cost no more than one: the pieces that the package cleans share one limit. */
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

const KEY = `sk-proj-${"a1B2".repeat(12)}`;
/** An address that holds a text of 900,000 characters, with a key at its start. */
const LONG = `data:text/csv,key%20${KEY}%20`.padEnd(900_000, "a%2C");
const CLEANED = "data:text/csv,key%20[removed]%20";
type Obj = { [k: string]: JsonValue };
const event = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const times = (n: number, make: (i: number) => Obj): Obj[] => Array.from({ length: n }, (_, i) => make(i));
/** The long texts that came out: how many were read and cleaned, and how many were left out unread. */
function count(events: Obj[]): { cleaned: number; leftOut: number; keys: number } {
  const n = createAdkNormalizer({ hostCompletion: true });
  const out: AgEvent[] = [...events.flatMap((e) => n.push(e)), ...n.flush()];
  const text = JSON.stringify(out);
  return { cleaned: text.split(CLEANED).length - 1, leftOut: text.split('"[removed]"').length - 1, keys: text.split(KEY).length - 1 };
}

describe("one event has one limit for all its pieces", () => {
  it("60 parts that the package does not know: the first is read, the others are left out", () => {
    expect(count([event(times(60, () => ({ tomorrow: { a: LONG } })))])).toEqual({ cleaned: 1, leftOut: 59, keys: 0 });
  });

  it("the next event has a new limit, and short texts stay however many there are", () => {
    expect(count(times(3, () => event([{ tomorrow: { a: LONG } }])))).toEqual({ cleaned: 3, leftOut: 0, keys: 0 });
    expect(count([event(times(60, () => ({ tomorrow: { a: `data:text/csv,key%20${KEY}%20a` } })))])).toEqual({ cleaned: 60, leftOut: 0, keys: 0 });
  });

  const call = (i: number): Obj => ({ functionCall: { id: `c${i}`, name: "t", args: {} } });
  const result = (i: number): Obj => ({ functionResponse: { id: `c${i}`, name: "t", response: { ok: true }, parts: [{ inlineData: { mimeType: "a/b", data: "AA==", tomorrow: LONG } }] } });
  it.each<[string, Obj[]]>([
    ["a record of many parts", [event(times(4, (i) => ({ text: `t${i}`, videoMetadata: { tomorrow: LONG } })))]],
    ["a text where a record belongs", [event(times(4, (i) => ({ text: `t${i}`, videoMetadata: LONG })))]],
    ["the media of many results", [event(times(4, call)), event(times(4, result))]],
    ["the event's own records", [event([{ text: "a" }], { citationMetadata: { citations: times(3, () => ({ uri: "u", tomorrow: LONG })) }, actions: { renderUiWidgets: [{ id: "w", tomorrow: LONG }] } })]],
    ["parts and records together", [event([{ tomorrow: LONG }, { text: "a", videoMetadata: { tomorrow: LONG } }], { citationMetadata: { citations: [{ uri: "u", tomorrow: LONG }] }, actions: { renderUiWidgets: [{ id: "w", tomorrow: LONG }] } })]],
  ])("%s", (_name, events) => {
    expect(count(events)).toEqual({ cleaned: 1, leftOut: 3, keys: 0 });
  });

  it("a text of more than half the limit goes out whole wherever it stands: nothing is read twice for one event", () => {
    const text = "data:text/csv,a%20table%20".padEnd(600_000, "a%2C");
    const places: Obj[] = [
      event([{ tomorrow: { a: text } }]),
      event([{ text: "a", videoMetadata: { tomorrow: text } }]),
      event([{ text: "a", videoMetadata: text }]),
      event([{ functionCall: { id: "c1", name: "t", args: {} } }, { functionResponse: { id: "c1", name: "t", response: { ok: true }, parts: [{ inlineData: { mimeType: "a/b", data: "AA==", tomorrow: text } }] } }]),
      event([{ text: "a" }], { citationMetadata: { citations: [{ uri: "u", tomorrow: text }] } }),
      event([{ text: "a" }], { actions: { renderUiWidgets: [{ id: "w", tomorrow: text }] } }),
      { kind: "tomorrow", a: text },
    ];
    for (const one of places) {
      const n = createAdkNormalizer({ hostCompletion: true });
      expect(JSON.stringify([...n.push(one), ...n.flush()]).includes(text), JSON.stringify(one).slice(0, 120)).toBe(true);
    }
  });

  it("a signature and a file's bytes beside a field that the package does not know stay byte for byte", () => {
    const signature = (n: number): string => `sk-proj-${`Zz9${n}`.repeat(40)}==`;
    const bytes = Buffer.from(`Bearer ${KEY}`).toString("base64");
    const n = createAdkNormalizer({ hostCompletion: true });
    const parts: Obj[] = [
      { text: "a", thoughtSignature: signature(1), videoMetadata: { tomorrow: KEY } },
      { functionCall: { id: "c1", name: "t", args: {} }, thoughtSignature: signature(2) },
      { toolCall: { id: "g", toolType: "T", args: {} }, thoughtSignature: signature(3), speechMetadata: { tomorrow: KEY } },
      { functionResponse: { id: "c1", name: "t", response: { ok: true }, thoughtSignature: signature(4), parts: [{ inlineData: { mimeType: "a/b", data: bytes, tomorrow: KEY } }] } },
    ];
    const text = JSON.stringify([...n.push(event(parts, { citationMetadata: { tomorrow: KEY } })), ...n.flush()]);
    for (const n of [1, 2, 3, 4]) expect(text, `signature ${n}`).toContain(JSON.stringify(signature(n)));
    expect(text).toContain(`"data":"${bytes}"`);
    expect(text).not.toContain(KEY);
  });
});
