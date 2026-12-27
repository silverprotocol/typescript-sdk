/**
 * The metadata entries ADK reserves for its own components, by the beginning of
 * their name, are not carried: not in the block that carries an event's
 * metadata, and not in a native that is carried whole.
 */
import { type AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const STAMP = "a-planted-stamp";
const reserved: Obj = { __adk_internal_tool_call_integrity: { hmac: STAMP }, __adk_internal_restored: STAMP, __adk_internal_: STAMP };
/** Near misses: another name, another place in the name, and a nested entry. */
const kept: Obj = { __adk_internal: "a", __ADK_INTERNAL_x: "b", "x:__adk_internal_x": "c", own: { __adk_internal_x: "d" } };
const run = (event: Obj): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i" });
  return [...n.push(event), ...n.flush()];
};
const adk = (more: Obj): Obj => ({ invocationId: "inv", author: "agent", content: { role: "model", parts: [{ text: "Hi." }] }, ...more });

describe("ADK's reserved metadata entries", () => {
  it("are left out of the block that carries an event's metadata, and of the stored message", () => {
    const out = run(adk({ customMetadata: { ...reserved, ...kept } }));
    expect(JSON.stringify(out)).not.toContain(STAMP);
    expect(JSON.stringify(reduce(out))).not.toContain(STAMP);
    expect(JSON.stringify(out)).toContain(`"customMetadata":${JSON.stringify(kept)}`);
  });

  it("leave no block when an event's metadata held nothing else", () => {
    expect(run(adk({ customMetadata: reserved }))).toEqual(run(adk({})));
  });

  it.each(["customMetadata", "custom_metadata"])("are left out of a native carried whole, in its %s", (key) => {
    const out = run({ author: "agent", [key]: { ...reserved, ...kept } });
    expect(out.map((e) => e.type)).toEqual(["ext.google.unparsed"]);
    expect(JSON.stringify(out)).not.toContain(STAMP);
    expect(Reflect.get(out[0] ?? {}, "native")).toEqual({ author: "agent", [key]: kept });
  });
});

describe("a state change that is no map of entries", () => {
  it("is left out: a client can apply nothing else to its state", () => {
    for (const stateDelta of [[], "x", 5] as JsonValue[]) {
      const out = run(adk({ actions: { stateDelta } }));
      expect(out.some((e) => e.type === "state.delta"), JSON.stringify(stateDelta)).toBe(false);
      expect(reduce(out).needsResync, JSON.stringify(stateDelta)).toBe(false);
    }
  });
});
