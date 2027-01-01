/** Each entry of `mapping-changes.json` has to be what this version does: its events give those under `after`, and none under `before`. */
import { readFileSync } from "node:fs";
import { AgEvent } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createVercelNormalizer, type VercelNormalizerOptions } from "./index.js";

type Entry = { change: string; options: VercelNormalizerOptions; native: object[]; before: object[]; after: object[] };
/** An entry for something that is withheld gives no input and no events. */
const entries = (JSON.parse(readFileSync(new URL("../mapping-changes.json", import.meta.url), "utf8")) as (Entry | { withheld: string })[]).filter((one): one is Entry => !("withheld" in one));

describe("mapping-changes.json", () => {
  it.each(entries.map((one) => [one.change.slice(0, 60), one] as const))("%s", (_, { options, native, before, after }) => {
    const n = createVercelNormalizer({ invokeId: "i", ...options });
    const events = [...native.flatMap((e) => n.push(e)), ...n.flush()];
    expect(after.length).toBeGreaterThan(0);
    for (const event of after) expect(events).toContainEqual({ ...event, seq: expect.any(Number) });
    for (const event of before) expect(events).not.toContainEqual({ ...event, seq: expect.any(Number) });
    for (const event of [...before, ...after]) expect(AgEvent.safeParse({ ...event, seq: 0 }).success).toBe(true);
  });
});
