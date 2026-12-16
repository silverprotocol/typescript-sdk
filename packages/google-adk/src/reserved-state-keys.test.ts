/**
 * ADK-reserved session-state keys (@google/adk 2.6.0,
 * sessions/internal_state.js isInternalStateKey).
 *
 * ADK reserves the session-state keys whose name, after at most one leading
 * "app:", "user:" or "temp:" scope, begins with "__adk_internal_". Its own
 * components write such keys into the state delta of the events the runner
 * yields. An entry under such a key is omitted whatever its value: a string, an
 * object, a boolean or null. Keys ADK's rule does not match (a second scope,
 * another prefix first, the prefix mid-name, the prefix without its last
 * underscore, another letter case, a value nested inside another entry) are
 * carried byte-identical.
 *
 * Session state leaves this package at two exits, and both apply the rule:
 * - the `state.delta` an ADK event's `actions.stateDelta` maps to (src/index.ts
 *   :2110, scrubStateMap at src/auth-objects.ts :260);
 * - the `ext.google.unparsed` payload of a native that is not an ADK event,
 *   whose `actions.stateDelta` (or `actions.state_delta`, as an event
 *   serialized from Python spells it) is otherwise carried as the native held
 *   it (src/index.ts :3111, nativeWithoutReservedState).
 * The package emits no state.snapshot, and no other carry holds session state.
 */
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";
import { scrubStateMap } from "./auth-objects.js";
import { isJsonObject } from "./json-guards.js";

type Obj = { [k: string]: JsonValue };

const PLANTED_A = "PLANTED-reserved-value-a";
const PLANTED_R = "PLANTED-reserved-value-r";
/** A credential-shaped value in its two forms: a JSON string and an object. */
const AS_STRING = JSON.stringify({ access_token: PLANTED_A, refresh_token: PLANTED_R, client_id: "cid-1" });
const AS_OBJECT: Obj = { access_token: PLANTED_A, refresh_token: PLANTED_R, client_id: "cid-1" };

const RESERVED: Obj = {
  __adk_internal_example: AS_STRING,
  "user:__adk_internal_example": AS_OBJECT,
  "app:__adk_internal_example": AS_STRING,
  "temp:__adk_internal_example": AS_OBJECT,
  __adk_internal_marker: true,
  __adk_internal_: null,
};
const NEAR_MISSES: Obj = {
  "app:user:__adk_internal_example": "two scopes: ADK strips one",
  "x:__adk_internal_example": "another prefix first",
  __adk_internalexample: "no last underscore",
  __ADK_INTERNAL_example: "another letter case",
  profile: { __adk_internal_example: "nested inside another entry" },
  host__adk_internal_example: "the prefix mid-name",
  "user:my__adk_internal_example": "the prefix mid-name under a scope",
  note: "kept",
};

function stateDeltaPatches(stateDelta: JsonValue): { out: AgEvent[]; patches: JsonValue[] } {
  const n = createAdkNormalizer({ invokeId: "r" });
  const out = [
    ...n.push({ invocationId: "inv-1", author: "agent", content: { role: "model", parts: [{ text: "ok" }] }, actions: { stateDelta } }),
    ...n.flush(),
  ];
  return { out, patches: out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch) };
}

describe("ADK-reserved session-state keys are omitted by name", () => {
  it("each reserved key, bare or under one scope, is omitted whatever its value (string, object, boolean, null); the near misses ride byte-identical", () => {
    const { out, patches } = stateDeltaPatches({ ...RESERVED, ...NEAR_MISSES });
    expect(patches).toHaveLength(1);
    expect(JSON.stringify(patches[0])).toBe(JSON.stringify(NEAR_MISSES));
    const serialized = JSON.stringify(out);
    expect(serialized.includes(PLANTED_A)).toBe(false);
    expect(serialized.includes(PLANTED_R)).toBe(false);
    const folded = reduce(out);
    expect(folded.needsResync).toBe(false);
    expect(JSON.stringify(folded.result).includes(PLANTED_A)).toBe(false);
  });

  it("each value form alone under a reserved key is omitted: the string form and the object form", () => {
    for (const value of [AS_STRING, AS_OBJECT]) {
      const { out, patches } = stateDeltaPatches({ __adk_internal_example: value, note: "kept" });
      expect(patches).toEqual([{ note: "kept" }]);
      expect(JSON.stringify(out).includes(PLANTED_R)).toBe(false);
    }
  });

  it("a state delta holding only reserved entries yields one state.delta whose patch is {}", () => {
    expect(stateDeltaPatches({ __adk_internal_marker: true }).patches).toEqual([{}]);
  });

  it("the event-type sequence is that of the same native with the reserved entries removed", () => {
    const withReserved = stateDeltaPatches({ ...RESERVED, note: "kept" }).out.map((e) => e.type);
    const without = stateDeltaPatches({ note: "kept" }).out.map((e) => e.type);
    expect(withReserved).toEqual(without);
  });

  it("near misses alone are carried exactly as before (negative control)", () => {
    expect(scrubStateMap(NEAR_MISSES)).toEqual(NEAR_MISSES);
    expect(JSON.stringify(scrubStateMap(NEAR_MISSES))).toBe(JSON.stringify(NEAR_MISSES));
  });
});

function unparsedPayload(native: Obj): { out: AgEvent[]; payload: JsonValue } {
  const n = createAdkNormalizer({ invokeId: "u" });
  const out = [...n.push(native), ...n.flush()];
  const carries = out.filter((e) => e.type === "ext.google.unparsed");
  expect(carries).toHaveLength(1);
  const carry: unknown = carries[0];
  return { out, payload: isJsonObject(carry) ? (carry["native"] ?? null) : null };
}

describe("ADK-reserved session-state keys in the unparsed payload of a native that is not an ADK event", () => {
  it.each([
    ["stateDelta", { invocationId: 7, author: "agent" }],
    ["state_delta", { invocation_id: 7, author: "agent" }],
  ] as const)("each reserved key is removed from the payload's %s whatever its value; the near misses and every other member ride byte-identical", (member, envelope) => {
    const native: Obj = { ...envelope, actions: { [member]: { ...RESERVED, ...NEAR_MISSES }, skipSummarization: true } };
    const { out, payload } = unparsedPayload(native);
    expect(JSON.stringify(payload)).toBe(JSON.stringify({ ...envelope, actions: { [member]: NEAR_MISSES, skipSummarization: true } }));
    expect(JSON.stringify(out).includes(PLANTED_A)).toBe(false);
    expect(JSON.stringify(out).includes(PLANTED_R)).toBe(false);
  });

  it("a native whose state map holds no reserved key is carried as before (negative control)", () => {
    const native: Obj = { invocationId: 7, author: "agent", actions: { stateDelta: { ...NEAR_MISSES } } };
    expect(JSON.stringify(unparsedPayload(native).payload)).toBe(JSON.stringify(native));
  });

  it("the pushed native is not changed", () => {
    const native: Obj = { invocationId: 7, author: "agent", actions: { stateDelta: { __adk_internal_example: AS_OBJECT, note: "kept" } } };
    const before = JSON.stringify(native);
    unparsedPayload(native);
    expect(JSON.stringify(native)).toBe(before);
  });
});
