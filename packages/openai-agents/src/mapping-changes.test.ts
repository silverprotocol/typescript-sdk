/** Each entry of `mapping-changes.json` has to be what this version does: its native input gives the events under `after`. */
import { readFileSync } from "node:fs";
import { AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

type Entry = { change: string; options: OpenaiNormalizerOptions; native: JsonValue[]; before: object[]; after: object[] };
const entries = JSON.parse(readFileSync(new URL("../mapping-changes.json", import.meta.url), "utf8")) as Entry[];

describe("mapping-changes.json", () => {
  it.each(entries.map((one) => [one.change.slice(0, 60), one] as const))("%s", (_, { options, native, before, after }) => {
    const n = createOpenaiNormalizer({ invokeId: "i", ...options });
    const events = [...native.flatMap((one) => n.push(one)), ...n.flush()];
    for (const event of after) expect(events).toContainEqual({ ...event, seq: expect.any(Number) });
    const plain = events.map(({ seq: _, ...event }) => JSON.stringify(event));
    expect(before.every((event) => plain.includes(JSON.stringify(event)))).toBe(false);
    for (const event of [...before, ...after]) expect(AgEvent.safeParse({ ...event, seq: 0 }).success).toBe(true);
  });
});
