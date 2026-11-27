/**
 * A native that is not an ADK event rides ext.google.unparsed with the raw
 * payload (spec §8.0, graceful degradation). Its shared-state map is carried as
 * the native held it: an entry under ADK's invocation-scoped `temp:` prefix
 * stays in the payload, and a framework credential object in it is reduced in
 * place. The state.delta mapping of an ADK event omits `temp:` entries (spec
 * §8.0 item 31); the unparsed payload is not a state.delta patch.
 */
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";
import { isJsonObject } from "./json-guards.js";

type Obj = { [k: string]: JsonValue };

const TOKEN = "PLANTED-temp-string-value";
const SECRET = "PLANTED-temp-credential-secret";

function run(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "u" });
  return [...natives.flatMap((x) => n.push(x)), ...n.flush()];
}

function unparsedPayload(out: AgEvent[]): JsonValue {
  const carries = out.filter((e) => e.type === "ext.google.unparsed");
  expect(carries).toHaveLength(1);
  const carry: unknown = carries[0];
  return isJsonObject(carry) ? (carry["native"] ?? null) : null;
}

describe("a native that is not an ADK event carries its temp: state entries in the unparsed payload", () => {
  it.each([
    ["stateDelta", { invocationId: 7, author: "agent" }],
    ["state_delta", { invocation_id: 7, author: "agent" }],
  ] as const)("a plain-string entry under a temp: key rides byte-identical, beside an ordinary entry (%s)", (member, envelope) => {
    const native: Obj = { ...envelope, actions: { [member]: { "temp:adk_tok": TOKEN, plain: "kept" } } };
    expect(JSON.stringify(unparsedPayload(run([native])))).toBe(JSON.stringify(native));
  });

  it("a credential object under a temp: key is reduced in place: its entry stays, its secret does not", () => {
    const native: Obj = {
      invocationId: 7,
      author: "agent",
      actions: {
        stateDelta: {
          "temp:adk_oauth_credential:k": { authType: "oauth2", oauth2: { clientId: "cid", accessToken: SECRET } },
          plain: "kept",
        },
      },
    };
    const out = run([native]);
    expect(JSON.stringify(out).includes(SECRET)).toBe(false);
    expect(unparsedPayload(out)).toEqual({
      invocationId: 7,
      author: "agent",
      actions: { stateDelta: { "temp:adk_oauth_credential:k": { authType: "oauth2", oauth2: { clientId: "cid" } }, plain: "kept" } },
    });
  });

  it("control: the same entries in an ADK event's state delta are omitted from its state.delta patch", () => {
    const out = run([
      {
        invocationId: "inv-1",
        author: "agent",
        content: { role: "model", parts: [{ text: "ok" }] },
        actions: { stateDelta: { "temp:adk_tok": TOKEN, plain: "kept" } },
      },
    ]);
    expect(out.filter((e) => e.type === "ext.google.unparsed")).toEqual([]);
    expect(out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch)).toEqual([{ plain: "kept" }]);
    expect(JSON.stringify(out).includes(TOKEN)).toBe(false);
  });
});
