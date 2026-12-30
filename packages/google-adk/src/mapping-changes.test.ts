/** Each entry of `mapping-changes.json` has to be what this version does: its events give those under `after`, and none under `before`. */
import { readFileSync } from "node:fs";
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer, type AdkNormalizerOptions } from "./index.js";

type Entry = { change: string; options: AdkNormalizerOptions; native: JsonValue[]; before: object[]; after: object[] };
/** An entry for something that is withheld gives no input and no events. */
const entries = (JSON.parse(readFileSync(new URL("../mapping-changes.json", import.meta.url), "utf8")) as (Entry | { withheld: string })[]).filter((one): one is Entry => !("withheld" in one));

/** An event as text, without its number. */
const canonical = (event: object): string => JSON.stringify(event, (key, v: unknown) => (key === "seq" ? undefined : typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

describe("mapping-changes.json", () => {
  it.each(entries.map((one) => [one.change.slice(0, 60), one] as const))("%s", (_, { options, native, before, after }) => {
    const n = createAdkNormalizer({ invokeId: "i", ...options });
    const events = [...native.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
    expect(after.length).toBeGreaterThan(0);
    expect(before.length).toBeGreaterThan(0);
    for (const event of after) expect(events).toContainEqual({ ...event, seq: expect.any(Number) });
    // Now none of those before, or not as often.
    const often = (list: readonly object[], event: object): number => list.filter((one) => canonical(one) === canonical(event)).length;
    for (const event of before) expect(often(events, event)).toBeLessThan(often(before, event));
    for (const event of [...before, ...after]) expect(AgEvent.safeParse({ ...event, seq: 0 }).success).toBe(true);
  });
});
