/**
 * The two `ext.google.unparsed` carries and credential material (spec §8.0
 * item 28 (c), which reaches the unparsed payload).
 *
 * An unmatched functionResponse (no id, or an empty one, and no pending call
 * under its name) and a native that is not an ADK event both ride
 * `ext.google.unparsed`. Each ADK AuthCredential and each response named
 * adk_request_credential inside the payload, at any depth, is reduced in place
 * to its non-secret members; every other member, the response's `name`
 * included, rides unchanged, and no `error` event stands in for the carry. A
 * reply named adk_request_credential keeps its allowlisted carry, and a
 * payload without credential material rides whole.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, createAdkNormalizer } from "./index.js";
import { reduceCarried, reduceCarriedOrThrow } from "./auth-objects.js";

type Obj = { [k: string]: JsonValue };
type Ev = { type: string; [k: string]: unknown };

const SECRET = "SECRET-LEAF";

/** An OAuth2 credential with secret and non-secret members, in either spelling. */
const cred = (spelling: "camel" | "snake" = "camel"): Obj =>
  spelling === "camel"
    ? {
        authType: "oauth2",
        oauth2: {
          clientId: "cid-1",
          clientSecret: `${SECRET}-cs`,
          redirectUri: "https://app.example/cb",
          accessToken: `${SECRET}-at`,
          refreshToken: `${SECRET}-rt`,
        },
      }
    : {
        auth_type: "oauth2",
        oauth2: {
          client_id: "cid-1",
          client_secret: `${SECRET}-cs`,
          redirect_uri: "https://app.example/cb",
          access_token: `${SECRET}-at`,
          refresh_token: `${SECRET}-rt`,
        },
      };
/** What cred() reduces to: its non-secret members only. */
const reducedCred = (spelling: "camel" | "snake" = "camel"): Obj =>
  spelling === "camel"
    ? { authType: "oauth2", oauth2: { clientId: "cid-1", redirectUri: "https://app.example/cb" } }
    : { auth_type: "oauth2", oauth2: { client_id: "cid-1", redirect_uri: "https://app.example/cb" } };

const serviceAccount: Obj = {
  authType: "serviceAccount",
  serviceAccount: {
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    serviceAccountCredential: {
      type: "service_account",
      projectId: "proj-1",
      privateKeyId: `${SECRET}-kid`,
      privateKey: `${SECRET}-pk`,
      clientEmail: "sa@proj-1.iam.gserviceaccount.com",
      clientId: "1234",
      tokenUri: "https://oauth2.googleapis.com/token",
      universeDomain: "googleapis.com",
    },
  },
};
const reducedServiceAccount: Obj = {
  authType: "serviceAccount",
  serviceAccount: {
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    serviceAccountCredential: {
      tokenUri: "https://oauth2.googleapis.com/token",
      universeDomain: "googleapis.com",
    },
  },
};

/** A response with no id and no pending call under its name: the orphan arm. */
const orphan = (fr: Obj): Obj => ({ invocationId: "inv-o", author: "helper", content: { role: "user", parts: [{ functionResponse: fr }] } });
const finalText: Obj = { invocationId: "inv-o", author: "helper", content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" };

function run(natives: Obj[], host = true): Ev[] {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "o", ...(host ? { hostCompletion: true } : {}) });
  return [...natives.flatMap((e) => n.push(e)), ...(host ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : []), ...n.flush()] as Ev[];
}
const errors = (out: Ev[]): Ev[] => out.filter((e) => e.type === "error");
const unparsed = (out: Ev[]): Ev[] => out.filter((e) => e.type === "ext.google.unparsed");
const NO_EVENT: Ev = { type: "none" };
/** What the notice of a response that answers no call says; the response goes along since run() asks for it. */
const LATE = { unit: "part", reason: "unplaced", name: "functionResponse" };

/** [label, planted functionResponse, what the carry holds] */
const PLANTED: Array<[string, Obj, Obj]> = [
  ["in response", { name: "ghost", response: { result: cred(), ok: true } }, { name: "ghost", response: { result: reducedCred(), ok: true } }],
  [
    "in response, snake_case",
    { name: "ghost", response: { result: cred("snake") } },
    { name: "ghost", response: { result: reducedCred("snake") } },
  ],
  [
    "with an empty id",
    { id: "", name: "ghost", response: { result: cred() } },
    { id: "", name: "ghost", response: { result: reducedCred() } },
  ],
  [
    "three levels down in response",
    { name: "ghost", response: { a: { b: { c: cred(), keep: "x" } } } },
    { name: "ghost", response: { a: { b: { c: reducedCred(), keep: "x" } } } },
  ],
  [
    "in an array in response",
    { name: "ghost", response: { list: [1, cred(), "two"] } },
    { name: "ghost", response: { list: [1, reducedCred(), "two"] } },
  ],
  [
    "in parts, beside a media part",
    { name: "ghost", response: { ok: true }, parts: [{ inlineData: { mimeType: "text/plain", data: "aGk=" } }, cred()] },
    { name: "ghost", response: { ok: true }, parts: [{ inlineData: { mimeType: "text/plain", data: "aGk=" } }, reducedCred()] },
  ],
  ["as the whole response", { name: "ghost", response: cred() }, { name: "ghost", response: reducedCred() }],
  [
    "at the functionResponse top level, beside a clean response and its siblings",
    { name: "ghost", response: { ok: true }, extra: cred(), willContinue: false, scheduling: "SILENT" },
    { name: "ghost", response: { ok: true }, extra: reducedCred(), willContinue: false, scheduling: "SILENT" },
  ],
  [
    "a service-account credential keeps its non-secret members",
    { name: "ghost", response: { sa: serviceAccount } },
    { name: "ghost", response: { sa: reducedServiceAccount } },
  ],
  [
    "a resourceRef credential loses its reference, which can name a project",
    { name: "ghost", response: { key: { authType: "apiKey", apiKey: `${SECRET}-key`, resourceRef: "projects/p/secrets/s" } } },
    { name: "ghost", response: { key: { authType: "apiKey" } } },
  ],
  [
    "as a nested credential-request reply",
    { name: "ghost", response: { relayed: { name: "adk_request_credential", response: { token: `${SECRET}-relayed` } } } },
    { name: "ghost", response: { relayed: { name: "adk_request_credential", response: {} } } },
  ],
];

describe("an unmatched functionResponse holding credential material", () => {
  it.each(PLANTED)("%s: one carry, reduced in place, and no error", (_label, fr, expected) => {
    const out = run([orphan(fr), finalText]);
    expect(errors(out)).toEqual([]);
    const carries = unparsed(out);
    expect(carries).toHaveLength(1);
    const { seq: _seq, ...carry } = carries[0] ?? NO_EVENT;
    expect(carry).toEqual({ type: "ext.google.unparsed", ...LATE, native: { functionResponse: expected } });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(out.some((e) => e.type === "tool.done")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it.each(PLANTED)("%s: the run equals the run of the pre-reduced response", (_label, fr, expected) => {
    expect(run([orphan(fr), finalText])).toEqual(run([orphan(expected), finalText]));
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

describe("negative controls: a carry without credential material rides whole", () => {
  it.each([
    ["no credential at all", { name: "ghost", response: { token: "not-a-credential-here", state: "ok" }, willContinue: false }],
    ["a credential type with no credential member", { name: "ghost", response: { authType: "oauth2", oauth2: null } }],
    ["a credential member with an unknown type", { name: "ghost", response: { authType: "bearer", http: { scheme: "bearer" } } }],
    ["a credential-request name without a response member", { name: "ghost", response: { inner: { name: "adk_request_credential", result: { ok: 1 } } } }],
  ] as Array<[string, Obj]>)("%s: rides ext.google.unparsed whole, and no error", (_label, fr) => {
    const out = run([orphan(fr), finalText]);
    expect(errors(out)).toEqual([]);
    expect(unparsed(out)).toHaveLength(1);
    const { seq: _seq, ...carry } = unparsed(out)[0] ?? NO_EVENT;
    expect(carry).toEqual({ type: "ext.google.unparsed", ...LATE, native: { functionResponse: fr } });
  });

  it("a reply named adk_request_credential keeps its allowlisted carry: id, name and the auth config's non-secret members", () => {
    const fr: Obj = {
      name: "adk_request_credential",
      response: {
        credentialKey: "k-1",
        authScheme: { type: "oauth2" },
        exchangedAuthCredential: cred(),
        extra: `${SECRET}-extra`,
      },
      willContinue: true,
    };
    const out = run([orphan(fr), finalText]);
    expect(errors(out)).toEqual([]);
    const { seq: _seq, ...carry } = unparsed(out)[0] ?? NO_EVENT;
    expect(carry).toEqual({
      type: "ext.google.unparsed",
      ...LATE,
      native: {
        functionResponse: {
          name: "adk_request_credential",
          response: { credentialKey: "k-1", authScheme: { type: "oauth2" }, exchangedAuthCredential: reducedCred() },
        },
      },
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("a resolved response holding a credential still maps to tool.done (only the unparsed carries change)", () => {
    const call: Obj = {
      invocationId: "inv-o",
      author: "helper",
      content: { role: "model", parts: [{ functionCall: { name: "ghost", id: "g-1", args: {} } }] },
      finishReason: "STOP",
    };
    const out = run([call, orphan({ name: "ghost", id: "g-1", response: { result: cred() } }), finalText]);
    expect(errors(out)).toEqual([]);
    expect(unparsed(out)).toEqual([]);
    expect(out.filter((e) => e.type === "tool.done")).toHaveLength(1);
  });
});

describe("a native that is not an ADK event, holding credential material", () => {
  /** An event serialized from ADK-Python: snake_case members, no `invocationId`, no object `content`. */
  const pyNative = (stateEntry: JsonValue): Obj => ({
    invocation_id: "inv-py",
    author: "helper",
    actions: { state_delta: { "user:cred": stateEntry, plain: 1 } },
    custom_metadata: { "a2a:task_id": "t-1", note: "kept" },
  });

  it.each([
    ["snake_case", cred("snake"), reducedCred("snake")],
    ["camelCase", cred(), reducedCred()],
  ] as Array<[string, Obj, Obj]>)("a %s credential in a state entry is reduced in place; every other member rides", (_label, entry, reduced) => {
    const out = run([pyNative(entry)], false);
    expect(errors(out)).toEqual([]);
    const carries = unparsed(out);
    expect(carries).toHaveLength(1);
    const { seq: _seq, ...carry } = carries[0] ?? NO_EVENT;
    expect(carry).toEqual({
      type: "ext.google.unparsed",
      unit: "event",
      reason: "unknown",
      native: { invocation_id: "inv-py", author: "helper", actions: { state_delta: { "user:cred": reduced, plain: 1 } }, custom_metadata: { note: "kept" } },
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(run([pyNative(entry)], false)).toEqual(run([pyNative(reduced)], false));
  });

  it("control: the same native without credential material rides whole, less the metadata entries never carried", () => {
    const out = run([pyNative({ theme: "dark" })], false);
    const { seq: _seq, ...carry } = unparsed(out)[0] ?? NO_EVENT;
    expect(carry).toEqual({
      type: "ext.google.unparsed",
      unit: "event",
      reason: "unknown",
      native: { invocation_id: "inv-py", author: "helper", actions: { state_delta: { "user:cred": { theme: "dark" }, plain: 1 } }, custom_metadata: { note: "kept" } },
    });
    expect(errors(out)).toEqual([]);
  });
});

describe("reduceCarriedOrThrow: the payload reducer has no empty fallback", () => {
  /** A value that cannot be walked: reading its members throws. */
  const unreadable = (): JsonValue =>
    new Proxy({ authType: "oauth2", oauth2: { accessToken: SECRET } } as Obj, {
      ownKeys() {
        throw new Error("unreadable");
      },
      getOwnPropertyDescriptor() {
        throw new Error("unreadable");
      },
      get() {
        throw new Error("unreadable");
      },
    });

  it("throws on a value it cannot reduce, where reduceCarried carries {}", () => {
    expect(() => reduceCarriedOrThrow(unreadable())).toThrow();
    expect(reduceCarried(unreadable())).toEqual({});
  });

  it("reduces exactly as reduceCarried on a readable value, and returns a value without credential material unchanged", () => {
    const v: JsonValue = { a: cred(), b: [cred("snake")], c: "x" };
    expect(reduceCarriedOrThrow(v)).toEqual(reduceCarried(v));
    const clean: JsonValue = { a: 1, b: ["x"] };
    expect(reduceCarriedOrThrow(clean)).toBe(clean);
  });
});
