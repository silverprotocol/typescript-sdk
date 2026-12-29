/**
 * ADK's OAuth-flow shared-state keys (spec §8.0 item 28 (b), §10 item 31).
 *
 * ADK-Python's Workflow authentication path (observed at google-adk 2.14.0)
 * writes the OAuth flow's `state` string under `adk_oauth_state:<id>` and, with
 * PKCE, the verifier credential under `adk_oauth_credential:<id>`, into the
 * state delta of the event that carries the credential-request call. An entry
 * whose key begins with either prefix is omitted from `state.delta`, whatever
 * its value, by its own name only: a key with another prefix before one of
 * these, a key without the colon, and a value nested inside another entry are
 * carried byte-identical.
 */
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";
import { scrubStateMap } from "./auth-objects.js";

type Obj = { [k: string]: JsonValue };

const STATE = "PLANTED-oauth-state-value";
const VERIFIER = "PLANTED-pkce-verifier";
/** The interrupt id shape the live capture carries: it holds colons itself. */
const ID = "wf_auth:wf_oauth@1/read_mail@1";

const NAMED: Obj = {
  [`adk_oauth_state:${ID}`]: STATE,
  [`adk_oauth_credential:${ID}`]: { authType: "oauth2", oauth2: { clientId: "cid-1", codeVerifier: VERIFIER } },
  "adk_oauth_state:x": STATE,
  "adk_oauth_credential:x": null,
  "adk_oauth_state:y": null,
  "adk_oauth_credential:y": `${VERIFIER}-as-a-string`,
  // The bare prefix, with no id after it, is under the prefix too.
  "adk_oauth_state:": STATE,
  "adk_oauth_credential:": null,
};
const NEAR_MISSES: Obj = {
  adk_oauth_state: "no colon",
  adk_oauth_credential: "no colon",
  "app:adk_oauth_state:x": "another prefix first",
  "app:adk_oauth_credential:x": "another prefix first",
  "ADK_OAUTH_STATE:x": "another letter case",
  "Adk_Oauth_Credential:x": "another letter case",
  profile: { "adk_oauth_state:x": "nested string member", "adk_oauth_credential:x": "nested" },
  note: "kept",
};

function stateDeltaPatches(stateDelta: JsonValue): { out: AgEvent[]; patches: JsonValue[] } {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "o" });
  const out = [
    ...n.push({ invocationId: "inv-1", author: "agent", content: { role: "model", parts: [{ text: "ok" }] }, actions: { stateDelta } }),
    ...n.flush(),
  ];
  return { out, patches: out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch) };
}

describe("ADK OAuth-flow shared-state keys are omitted by name", () => {
  it("a bare string and a null under each prefix, a typed verifier credential and an id with colons are omitted; the near misses ride byte-identical", () => {
    const { out, patches } = stateDeltaPatches({ ...NAMED, ...NEAR_MISSES });
    expect(patches).toHaveLength(1);
    expect(JSON.stringify(patches[0])).toBe(JSON.stringify(NEAR_MISSES));
    const serialized = JSON.stringify(out);
    expect(serialized.includes(VERIFIER)).toBe(false);
    expect(serialized.includes(STATE)).toBe(false);
    const folded = reduce(out);
    expect(folded.needsResync).toBe(false);
    expect(JSON.stringify(folded.result).includes(STATE)).toBe(false);
    const topKeys = Object.keys((folded.result.state ?? {}) as Obj);
    expect(topKeys.filter((k) => k.startsWith("adk_oauth_state:") || k.startsWith("adk_oauth_credential:"))).toEqual([]);
  });

  it("a state delta holding only named entries yields no state.delta", () => {
    const { patches } = stateDeltaPatches({ [`adk_oauth_state:${ID}`]: STATE });
    expect(patches).toEqual([]);
  });

  it("the event-type sequence is that of the same native with the named entries removed", () => {
    const withNamed = stateDeltaPatches({ ...NAMED, note: "kept" }).out.map((e) => e.type);
    const without = stateDeltaPatches({ note: "kept" }).out.map((e) => e.type);
    expect(withNamed).toEqual(without);
  });

  it("near misses alone are carried exactly as before", () => {
    expect(scrubStateMap(NEAR_MISSES)).toEqual(NEAR_MISSES);
  });

  it("a map with a named entry beside a value that is not JSON drops that value instead of throwing, as for any omitted entry", () => {
    // Without a named or other omitted entry, the map is parsed whole and a
    // non-JSON value throws; with one, the remaining entries are kept one by
    // one and a non-JSON value is dropped. push() hands the scrub a JSON copy
    // of the native, so this difference is visible at the function only.
    const fn = (): number => 1;
    expect(() => scrubStateMap({ fn, note: "kept" })).toThrow();
    expect(scrubStateMap({ "adk_oauth_state:x": STATE, fn, note: "kept" })).toEqual({ note: "kept" });
  });
});

describe("every carry of a native omits the entries under ADK's OAuth-flow keys, at any depth", () => {
  const state: Obj = { ...NAMED, "app:adk_oauth_state:x": "app-value", adk_oauth_state: "no-colon", "temp:x": "app-data", plain: 1 };
  const kept: Obj = { "app:adk_oauth_state:x": "app-value", adk_oauth_state: "no-colon", "temp:x": "app-data", plain: 1 };
  const ev = (parts: JsonValue[], more: Obj = {}): Obj => ({ invocationId: "inv", author: "a", content: { role: "model", parts }, ...more });
  const hi: JsonValue[] = [{ text: "Hi." }];
  const closed = ev(hi, { turnComplete: true, finishReason: "STOP" });
  it.each<[string, JsonValue[]]>([
    ["a native that is no ADK event", [{ author: "a", actions: { stateDelta: state } }]],
    ["one in Python's spelling", [{ author: "a", actions: { state_delta: state } }]],
    ["another place of such a native", [{ author: "a", session: { events: [{ state }] } }]],
    ["a result that answers no call", [ev([{ functionResponse: { name: "ghost", response: { state } } }])]],
    ["a part the package does not know", [ev([{ aFuturePart: { state } }])]],
    ["a part's metadata", [ev([{ text: "Hi.", partMetadata: { state } }])]],
    ["a server-side tool's call", [ev([{ toolCall: { args: { state } } }])]],
    ["custom metadata", [ev(hi, { customMetadata: { state } })]],
    ["a node's output", [ev([], { output: { state } })]],
    ["a node's output that holds nothing else to reduce", [ev([], { output: { state: { "adk_oauth_state:x": STATE, ...kept } } })]],
    ["an agent's state", [ev(hi, { actions: { agentState: { state } } })]],
    ["metadata that arrives after the turn", [closed, { invocationId: "inv", author: "a", customMetadata: { state } }]],
  ])("%s", (_place, natives) => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "i" });
    const out = JSON.stringify([...natives.flatMap((e) => n.push(e)), ...n.flush()]);
    for (const secret of [STATE, VERIFIER, "cid-1"]) expect(out).not.toContain(secret);
    // A state map (`stateDelta` under `actions`) loses its `temp:` entries as well; see carried-state.test.ts.
    const { "temp:x": _temp, ...ofMap } = kept;
    expect(out).toContain(JSON.stringify(/state(_d|D)elta/.test(out) ? ofMap : kept));
  });
});
