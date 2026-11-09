/**
 * An unmatched functionResponse (no pending call under its name) rides
 * `ext.google.unparsed` raw. One that holds credential material (an ADK
 * AuthCredential, or a response named adk_request_credential, at any depth)
 * takes the graceful-degradation rule's other branch instead: one fixed,
 * non-terminal `error` event in the carry's place, and nothing of the
 * response. A reserved-credential orphan keeps its allowlisted carry, and an
 * orphan without credential material still rides whole.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, createAdkNormalizer } from "./index.js";

/** The fixed error the facet emits, pinned whole (code and message are literals). */
const ORPHAN_ERROR = {
  type: "error",
  code: "adk_orphan_credential_response",
  message: "an ADK functionResponse that answers no pending call holds credential material, so it is not carried",
};

type Obj = { [k: string]: JsonValue };
type Ev = { type: string; [k: string]: unknown };

const SECRET = "SECRET-LEAF";
const cred = (spelling: "authType" | "auth_type" = "authType"): Obj => ({
  [spelling]: "oauth2",
  oauth2: { clientId: "cid-1", accessToken: `${SECRET}-at`, refreshToken: `${SECRET}-rt` },
});

/** A response with no id and no pending call under its name: the orphan arm. */
const orphan = (fr: Obj): Obj => ({ invocationId: "inv-o", author: "helper", content: { role: "user", parts: [{ functionResponse: fr }] } });
const finalText: Obj = { invocationId: "inv-o", author: "helper", content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" };

function run(natives: Obj[], host = true): Ev[] {
  const n = createAdkNormalizer({ invokeId: "o", ...(host ? { hostCompletion: true } : {}) });
  return [...natives.flatMap((e) => n.push(e)), ...(host ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : []), ...n.flush()] as Ev[];
}
const errors = (out: Ev[]): Ev[] => out.filter((e) => e.type === "error");
const unparsed = (out: Ev[]): Ev[] => out.filter((e) => e.type === "ext.google.unparsed");

const PLANTED: Array<[string, Obj]> = [
  ["in response", { name: "ghost", response: { result: cred() } }],
  ["in response, snake_case", { name: "ghost", response: { result: cred("auth_type") } }],
  ["three levels down in response", { name: "ghost", response: { a: { b: { c: cred() } } } }],
  ["in an array in response", { name: "ghost", response: { list: [1, cred()] } }],
  ["in parts", { name: "ghost", response: { ok: true }, parts: [{ inlineData: { mimeType: "text/plain", data: "aGk=" } }, cred()] }],
  ["as the whole response", { name: "ghost", response: cred() }],
  ["at the functionResponse top level, beside a clean response", { name: "ghost", response: { ok: true }, extra: cred() }],
  [
    "as a nested credential-request reply",
    { name: "ghost", response: { relayed: { name: "adk_request_credential", response: { token: `${SECRET}-relayed` } } } },
  ],
];

describe("an unmatched functionResponse holding credential material", () => {
  it.each(PLANTED)("%s: one fixed error in place of the carry, nothing of the response on the wire", (_label, fr) => {
    const out = run([orphan(fr), finalText]);
    expect(unparsed(out)).toEqual([]);
    const [err, ...rest] = errors(out);
    expect(rest).toEqual([]);
    if (err === undefined) throw new Error("no error event");
    const { seq: _seq, ...shape } = err;
    expect(shape).toEqual({ ...ORPHAN_ERROR, turnId: out.find((e) => e.type === "turn.start")?.["turnId"] });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).not.toContain("ghost");
    expect(out.some((e) => e.type === "tool.done")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("the error stands exactly where the carry stood, and the turn closes as it would with the carry", () => {
    const control = run([orphan({ name: "ghost", response: { result: { ok: true } } }), finalText]);
    const planted = run([orphan({ name: "ghost", response: { result: cred() } }), finalText]);
    expect(unparsed(control)).toHaveLength(1);
    expect(errors(planted)).toHaveLength(1);
    expect(planted.map((e) => (e.type === "error" ? "ext.google.unparsed" : e.type))).toEqual(control.map((e) => e.type));
    expect(planted.filter((e) => /^turn\./.test(e.type))).toEqual(control.filter((e) => /^turn\./.test(e.type)));
  });

  it("is non-terminal: the fold keeps the turn's text and needs no resync, bare and with host completion", () => {
    for (const host of [false, true]) {
      const r = new Reducer();
      for (const e of run([orphan({ name: "ghost", response: { result: cred() } }), finalText], host)) r.push(e as never);
      expect(r.needsResync).toBe(false);
      const texts = r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "text");
      expect(texts).toHaveLength(1);
    }
  });
});

describe("negative controls: the carry is unchanged", () => {
  it.each([
    ["no credential at all", { name: "ghost", response: { token: "not-a-credential-here", state: "ok" }, willContinue: false }],
    ["a credential type with no credential member", { name: "ghost", response: { authType: "oauth2", oauth2: null } }],
    ["a credential member with an unknown type", { name: "ghost", response: { authType: "bearer", http: { scheme: "bearer" } } }],
    ["a credential-request name without a response member", { name: "ghost", response: { inner: { name: "adk_request_credential", result: { ok: 1 } } } }],
  ] as Array<[string, Obj]>)("%s: rides ext.google.unparsed whole, and no error", (_label, fr) => {
    const out = run([orphan(fr), finalText]);
    expect(errors(out)).toEqual([]);
    expect(unparsed(out)).toHaveLength(1);
    expect(unparsed(out)[0]).toMatchObject({ functionResponse: fr });
  });

  it("a reserved-credential orphan keeps its allowlisted carry (no error, no secret)", () => {
    const fr: Obj = { name: "adk_request_credential", response: { exchangedAuthCredential: cred() } };
    const out = run([orphan(fr), finalText]);
    expect(errors(out)).toEqual([]);
    expect(unparsed(out)).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("a resolved response holding a credential still maps to tool.done (only the orphan arm changes)", () => {
    const call: Obj = {
      invocationId: "inv-o",
      author: "helper",
      content: { role: "model", parts: [{ functionCall: { name: "ghost", id: "g-1", args: {} } }] },
      finishReason: "STOP",
    };
    const out = run([call, orphan({ name: "ghost", id: "g-1", response: { result: cred() } }), finalText]);
    expect(errors(out)).toEqual([]);
    expect(out.filter((e) => e.type === "tool.done")).toHaveLength(1);
  });
});
