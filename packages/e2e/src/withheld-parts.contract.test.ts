// Contract cases of the withholding leg of §10 item 99, for the package that lists what it withholds under §12 (Pi's
// mapping.json, `omissions`): what a run gives with a made-up key in a place is what it gives without it.
import { type AgEvent, HOST_ASK, type JsonValue, Reducer } from "@silverprotocol/core";
import { createPiNormalizer } from "@silverprotocol/pi";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Raw = { [member: string]: JsonValue };
/** Two made-up keys of different lengths, each found in one instance alone. */
const LEAVES = ["sk-MADEUP7731abcdef0123", "sk-MADEUPTOO9942fedcba98765432100123"] as const;
const NONE = "[removed]";
const usage = { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const message = (more: Raw = {}): Raw => ({ role: "assistant", content: [{ type: "text", text: "Hello." }], api: "a", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 1, ...more });
const open: Raw[] = [{ type: "agent_start" }, { type: "turn_start" }];
const reply = (more: Raw = {}): Raw[] => [{ type: "message_start", message: { ...message(more), content: [] } }, { type: "message_end", message: message(more) }, { type: "turn_end", message: message(more), toolResults: [] }];
const close: Raw = { type: "agent_end", messages: [] };
const question = (more: Raw): Raw => ({ type: HOST_ASK, ask: { askId: "q1", kind: "form", message: "Which one?", ...more } });

/** Each shape by its natives: with a key, or, without one, the same natives with the unit left out or the fixed string in its place. */
const SHAPES: Record<string, (key?: string) => Raw[]> = {
  "a key inside the provider's own stop reason": (key) => [...open, ...reply({ rawStopReason: `vendor/${key ?? NONE}` }), close],
  "a login in the address of a question": (key) => [...open, ...reply(), question(key === undefined ? {} : { url: `https://user:${key}@pay.example/x` }), close],
  "a login in the words of a question": (key) => [...open, ...reply(), question({ message: `Pay at ${key === undefined ? NONE : `https://user:${key}@pay.example/x`}` }), close],
  "a member named for a credential in an event of an unknown kind": (key) => [...open, { type: "later", note: "kept", ...(key === undefined ? {} : { apiKey: key }) }, ...reply(), close],
};
const CASES = Object.entries(SHAPES);
const run = (natives: Raw[]): Raw[] => {
  const normalizer = createPiNormalizer({ invokeId: "i1", threadId: "t", carryOriginal: true });
  const events = [...natives.flatMap((one) => normalizer.push(structuredClone(one))), ...normalizer.flush()];
  return JSON.parse(JSON.stringify(events)) as Raw[];
};
const fold = (events: Raw[]) => {
  const reader = new Reducer();
  for (const event of events) reader.push(event as unknown as AgEvent);
  return { needsResync: reader.needsResync, result: reader.result() };
};
/** What the first version with these rules gives for each shape without a key. */
const shipped = JSON.parse(readFileSync(new URL("withheld-parts.events.json", import.meta.url), "utf8")) as Record<string, Raw[]>;

describe("what a package withholds", () => {
  it.each(CASES)("pi, %s: nothing of it goes out, and the rest is as without it", (name, natives) => {
    expect(run(natives())).toEqual(shipped[name]);
    for (const key of LEAVES) {
      expect(JSON.stringify(natives(key))).toContain(key);
      const events = run(natives(key));
      // The sign of an event of an unknown kind says that its original is not whole (§8.0, graceful degradation, "The original").
      expect(events.map(({ partial, ...rest }) => (rest["type"] === "ext.silverprotocol.unparsed" && partial === true ? rest : partial === undefined ? rest : { ...rest, partial }))).toEqual(shipped[name]);
      const { needsResync, result } = fold(events);
      expect(needsResync).toBe(false);
      expect(JSON.stringify([events, result])).not.toContain(key);
    }
  });
  it("pi: what an answer or a provider needs back goes out as it came, a key in it included", () => {
    for (const key of LEAVES) {
      const events = run([...open, ...reply({ content: [{ type: "thinking", thinking: "Hm.", thinkingSignature: key }, { type: "text", text: "Hello." }] }), question({ token: key, requestState: key }), close]);
      expect(events.filter(({ type }) => type === "hitl.ask")).toMatchObject([{ token: key, requestState: key }]);
      expect(JSON.stringify(events.filter(({ type }) => String(type).startsWith("reasoning.")))).toContain(key);
    }
  });
});
