/** Each entry of `mapping-changes.json` has to be what this version does: its native input gives the events under `after`. */
import { readFileSync } from "node:fs";
import { AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

type Entry = { change: string; options: OpenaiNormalizerOptions; native: JsonValue[]; before: object[]; after: object[] };
// A withholding has no events in this file.
type Withheld = { withheld: string; first: Record<string, string>; notice: string };
const all = JSON.parse(readFileSync(new URL("../mapping-changes.json", import.meta.url), "utf8")) as (Entry | Withheld)[];
const entries = all.filter((one): one is Entry => !("withheld" in one));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
/** Entries that the given version brings, and that don't say yet which security notice covers them. */
const unnamed = (list: readonly (Entry | Withheld)[], of: string): string[] => list.flatMap((one) => ("withheld" in one && one.notice === "to follow" && Object.values(one.first).includes(of) ? [one.withheld] : []));

describe("mapping-changes.json", () => {
  it.each(entries.map((one) => [one.change.slice(0, 60), one] as const))("%s", (_, { options, native, before, after }) => {
    const n = createOpenaiNormalizer({ invokeId: "i", ...options });
    const events = [...native.flatMap((one) => n.push(one)), ...n.flush()];
    for (const event of after) expect(events).toContainEqual({ ...event, seq: expect.any(Number) });
    const plain = events.map(({ seq: _, ...event }) => JSON.stringify(event));
    expect(before.every((event) => plain.includes(JSON.stringify(event)))).toBe(false);
    for (const event of [...before, ...after]) expect(AgEvent.safeParse({ ...event, seq: 0 }).success).toBe(true);
  });
  it("no version goes out with an entry of its own that names no security notice", () => {
    expect(unnamed(all, version)).toEqual([]);
    // The check itself: it finds one of this version, and leaves one of a later version alone.
    const open: Withheld = { withheld: "w", first: { "1.0": "1.0.0-rc.0" }, notice: "to follow" };
    expect(unnamed([open], "1.0.0-rc.0")).toEqual(["w"]);
    expect([unnamed([open], "1.0.0-rc.1"), unnamed([{ ...open, notice: "N-1" }], "1.0.0-rc.0")]).toEqual([[], []]);
  });
});
