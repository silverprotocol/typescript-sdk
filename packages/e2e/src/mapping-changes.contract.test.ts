// Contract cases for the changes to a mapping that each package lists in its `mapping-changes.json`: the options, the native input,
// the events before and the events after. Fed the input, this version gives the later events, all of them valid, and they fold.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { AgEvent as AgEventSchema, type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Json = { [k: string]: JsonValue };
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}
const packages: ReadonlyArray<{ name: string; folder: string; make: (options: object) => Normalizer }> = [
  { name: "claude", folder: "claude-agent-sdk", make: (options) => createClaudeNormalizer({ invokeId: "i", ...options }) as Normalizer },
  { name: "openai", folder: "openai-agents", make: (options) => createOpenaiNormalizer({ invokeId: "i", ...options }) as Normalizer },
  { name: "adk", folder: "google-adk", make: (options) => createAdkNormalizer({ invokeId: "i", ...options }) as Normalizer },
  { name: "vercel", folder: "vercel-ai", make: (options) => createVercelNormalizer({ invokeId: "i", ...options }) as Normalizer },
  { name: "pi", folder: "pi", make: (options) => createPiNormalizer({ invokeId: "i", ...options }) as Normalizer },
];
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: JsonValue | undefined): JsonValue[] => (Array.isArray(v) ? v : []);
/** An event without its `seq`, with its members in one order. */
const canonical = (event: object): string => JSON.stringify(event, (key, v: unknown) => (key === "seq" ? undefined : typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const often = (events: readonly object[], event: object): number => events.filter((one) => canonical(one) === canonical(event)).length;

/** The entries of a package that are changes with events before and after; a withholding has its own cases elsewhere. */
function changes(folder: string): Json[] {
  const file = new URL(`../../${folder}/mapping-changes.json`, import.meta.url);
  return list(JSON.parse(readFileSync(file, "utf8")) as JsonValue).filter(isObject).filter((one) => !("withheld" in one));
}

describe.each(packages)("the changes to a mapping that $name lists", ({ folder, make }) => {
  const entries = changes(folder);
  it("each has its options, its native input and events before and after", () => {
    for (const one of entries) {
      expect(typeof one["change"], JSON.stringify(one).slice(0, 80)).toBe("string");
      expect(list(one["native"]).length, String(one["change"])).toBeGreaterThan(0);
      expect(list(one["after"]).length, String(one["change"])).toBeGreaterThan(0);
    }
  });
  if (entries.length === 0) return;
  it.each(entries.map((one) => [String(one["change"]).slice(0, 70), one] as const))("%s", (_, one) => {
    const normalizer = make(isObject(one["options"]) ? one["options"] : {});
    const events: AgEvent[] = [];
    expect(() => {
      for (const native of list(one["native"])) events.push(...normalizer.push(structuredClone(native) as never));
      events.push(...normalizer.flush());
    }).not.toThrow();
    const [before, after] = [list(one["before"]).filter(isObject), list(one["after"]).filter(isObject)];
    // This version gives the later events, in the order of the list and as often as it holds them,
    let from = 0;
    for (const event of after) {
      const at = events.findIndex((one, index) => index >= from && canonical(one) === canonical(event));
      expect(at, canonical(event)).toBeGreaterThanOrEqual(0);
      from = at + 1;
    }
    // and not all of the earlier ones as often as before;
    if (before.length > 0) expect(before.every((event) => often(events, event) >= often(before, event))).toBe(false);
    // the two lists are not the same;
    expect(before.map(canonical)).not.toEqual(after.map(canonical));
    // every event of both lists, and every event that goes out, is valid;
    for (const event of [...before, ...after]) expect(AgEventSchema.safeParse({ ...event, seq: 0 }).success, canonical(event)).toBe(true);
    for (const event of events) expect(AgEventSchema.safeParse(event).success, canonical(event)).toBe(true);
    // and what goes out folds.
    const fold = new Reducer();
    for (const event of events) fold.push(event);
    expect(fold.needsResync).toBe(false);
  });
});
