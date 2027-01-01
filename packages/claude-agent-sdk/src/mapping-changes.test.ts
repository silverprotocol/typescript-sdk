// Each entry of `mapping-changes.json` has to be what this version does: its messages give the events under `after`, and none under `before`.
import { readFileSync } from "node:fs";
import { AgEvent, JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

const isObject = (v: JsonValue | undefined): v is { [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: JsonValue | undefined): JsonValue[] => (Array.isArray(v) ? v : []);
const entries = list(JsonValue.parse(JSON.parse(readFileSync(new URL("../mapping-changes.json", import.meta.url), "utf8")))).filter(isObject).filter((one) => !("withheld" in one)); // that form gives no messages and no events

describe("mapping-changes.json", () => {
  it("has entries", () => expect(entries.length).toBeGreaterThan(0));
  it.each(entries.map((one) => [String(one["change"]).slice(0, 60), one] as const))("%s", (_, one) => {
    const n = createClaudeNormalizer({ invokeId: "i", ...(isObject(one["options"]) ? one["options"] : {}) });
    const events = [...list(one["native"]).flatMap((message) => n.push(message)), ...n.flush()];
    const [before, after] = [list(one["before"]).filter(isObject), list(one["after"]).filter(isObject)];
    expect(after.length).toBeGreaterThan(0);
    for (const event of after) expect(events).toContainEqual({ ...event, seq: expect.any(Number) });
    for (const event of before) expect(events).not.toContainEqual({ ...event, seq: expect.any(Number) });
    for (const event of [...before, ...after]) expect(AgEvent.safeParse({ ...event, seq: 0 }).success).toBe(true);
  });
});
