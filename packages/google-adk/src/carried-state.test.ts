/**
 * A state map inside a value that the package carries whole: `stateDelta` (or `state_delta`) under `actions`, at any depth.
 * The entries under the names ADK keeps for itself and the `temp:` ones, which ADK keeps for one run, are left out, as in a
 * `state.delta` (spec §8.0 item 28 (d)). Everything else stays byte for byte, and nothing shows that something is gone.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const OWN = ["__adk_internal_a", "app:__adk_internal_a", "user:__adk_internal_a", "temp:__adk_internal_a", "temp:x", "temp:adk_oauth_state:id"];
const own = (leaf: string): Obj => Object.fromEntries(OWN.map((k, i) => [k, i % 2 === 0 ? leaf : { deep: [leaf] }]));
/** Names that come close, and an entry of the app's. */
const KEPT: Obj = { temp: 1, "app:temp:x": 2, "app:user:__adk_internal_a": 3, x__adk_internal_a: 4, __adk_internal: 5, outer: { "temp:x": 6, __adk_internal_a: 7 }, plain: "kept" };

const ev = (parts: JsonValue[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const closed = ev([{ text: "Hi." }], { turnComplete: true, finishReason: "STOP" });
/** Each place in which the package carries a value whole. */
const CARRIES: ReadonlyArray<readonly [string, (value: Obj) => Obj[]]> = [
  ["an event that is none of ADK's", (v) => [{ author: "a", ...v, state: { "temp:x": "a member of another name", __adk_internal_a: 1 } }]],
  ["a node's output", (v) => [ev([], { output: v })]],
  ["an agent's state", (v) => [ev([], { actions: { agentState: { input: v } } })]],
  ["what comes after the turn", (v) => [closed, { invocationId: "i", author: "a", customMetadata: { v } }]],
  ["a result that answers no call", (v) => [ev([{ functionResponse: { name: "ghost", response: v } }])]],
  ["a part of an unknown kind", (v) => [ev([{ aFuturePart: v }])]],
  ["a part's metadata", (v) => [ev([{ text: "Hi.", partMetadata: v }])]],
];
const WAYS: ReadonlyArray<readonly [string, (map: Obj) => Obj]> = [
  ["", (map) => ({ actions: { stateDelta: map, other: 1 } })],
  [" in Python's spelling", (map) => ({ actions: { state_delta: map } })],
  [" deeper, in a list", (map) => ({ list: [{ actions: { stateDelta: map } }] })],
];

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "u" });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out;
}

describe.each(CARRIES)("in %s", (name, carry) => {
  it.each(WAYS)("a state map%s loses ADK's own entries and nothing else", (_way, wrap) => {
    const pushed = carry(wrap({ ...own("A-LEAF"), ...KEPT }));
    const before = JSON.stringify(pushed);
    const out = drive(pushed);
    expect(JSON.stringify(pushed)).toBe(before);
    expect(JSON.stringify(out)).not.toContain("A-LEAF");
    // A part of an unknown kind loses ADK's reserved names wherever they stand.
    if (name !== "a part of an unknown kind") expect(JSON.stringify(out)).toContain(JSON.stringify(KEPT));
    expect(out).toEqual(drive(carry(wrap(KEPT))));
    expect(drive(carry(wrap(own("A-LEAF"))))).toEqual(drive(carry(wrap({}))));
  });

  it("an `actions` that is a list, and a map of another name, are no state map", () => {
    for (const value of [{ actions: [{ stateDelta: { "temp:x": "stays" } }] }, { stateDelta: { "temp:x": "stays" } }, { actions: { state: { "temp:x": "stays" } } }] as Obj[]) expect(JSON.stringify(drive(carry(value)))).toContain('{"temp:x":"stays"}');
  });
});

it("control: the state.delta of an ADK event leaves the same entries out", () => {
  const out = drive([ev([{ text: "Hi." }], { actions: { stateDelta: { ...own("A-LEAF"), ...KEPT } } })]);
  expect(out.filter((e) => e.type === "state.delta")).toMatchObject([{ patch: KEPT }]);
  expect(JSON.stringify(out)).not.toContain("A-LEAF");
});
