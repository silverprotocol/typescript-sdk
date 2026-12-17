/**
 * ADK credential resumes, read through the google-adk facet (SPEC §8.0 item 28 (b)).
 *
 * Two engine-built resumes (the real @google/adk engine at the e2e pin over a
 * stub model): fixtures/adk-google-credentials/oauth-exchange
 * (adk-google-credentials-fixtures.gen.test.ts), where a `GoogleTool`'s OAuth
 * answer is exchanged and ADK stores the credential in session state under a
 * key it reserves, and fixtures/adk-confirm-batch/credential-beside-gated
 * (adk-confirm-batch-fixtures.gen.test.ts), where an API-key answer is
 * consumed and ADK records that under a reserved key. Every credential value
 * in them is a visibly synthetic `SYNTHETIC_…` or `SEED_…` string.
 *
 * The engine facts are pinned first, so the facet assertions cannot pass
 * vacuously: the resume's first event carries reserved entries in
 * `actions.stateDelta`, and in the OAuth resume one of them is a string that
 * holds both synthetic tokens. The facet then emits that event's `state.delta`
 * with no reserved entry, and no emitted event holds a synthetic credential
 * value. A planted control renames the reserved key and shows the same
 * detector finds the tokens on the wire.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "@silverprotocol/google-adk";

const ADK_GOOGLE_CREDENTIALS_DIR = join(import.meta.dirname, "..", "fixtures", "adk-google-credentials");
const ADK_CONFIRM_BATCH_DIR = join(import.meta.dirname, "..", "fixtures", "adk-confirm-batch");

/** The generator's synthetic values (adk-google-credentials-fixtures.gen.test.ts). */
const SYNTHETIC = ["SYNTHETIC_access_token", "SYNTHETIC_refresh_token", "SYNTHETIC_client_secret", "SYNTHETIC_auth_code"];

/** SPEC §8.0 item 28 (b): the prefix, directly or after one leading scope prefix. */
const SCOPES = ["app:", "user:", "temp:"];
const reserved = (key: string): boolean => {
  const scope = SCOPES.find((p) => key.startsWith(p));
  return (scope === undefined ? key : key.slice(scope.length)).startsWith("__adk_internal_");
};

type Native = { actions?: { stateDelta?: Record<string, unknown> } };
type Emitted = { type: string; patch?: Record<string, unknown> };

const raw = (dir: string, name: string): string => readFileSync(join(dir, name), "utf8");
const load = (dir: string, name: string): Native[] => JSON.parse(raw(dir, name)) as Native[];
const fold = (natives: unknown[], invokeId: string): Emitted[] => {
  const n = createAdkNormalizer({ invokeId });
  return [...natives.flatMap((x) => n.push(x)), ...n.flush()] as Emitted[];
};
const stateDeltas = (events: Emitted[]) => events.filter((e) => e.type === "state.delta");

describe("adk Google credential resume fixtures: the set", () => {
  it("the fixture set is complete (non-vacuity)", () => {
    expect(readdirSync(ADK_GOOGLE_CREDENTIALS_DIR).filter((f) => f.endsWith(".native.json")).sort()).toEqual(Object.keys(HASHES).sort());
  });

  it("each file's sha256 (first 16 hex) is pinned", () => {
    const got = Object.fromEntries(Object.keys(HASHES).map((f) => [f, createHash("sha256").update(raw(ADK_GOOGLE_CREDENTIALS_DIR, f)).digest("hex").slice(0, 16)]));
    expect(got).toEqual(HASHES);
  });
});

describe("adk Google credential resume oauth-exchange: engine facts", () => {
  const i1 = load(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke1.native.json");
  const i2 = load(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke2.native.json");

  it("the pause asks for the credential; the resume's first event stores it under a reserved key, as a string holding both synthetic tokens", () => {
    expect(JSON.stringify(i1)).toContain('"adk_request_credential"');
    const delta = i2[0]?.actions?.stateDelta ?? {};
    const keys = Object.keys(delta);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every(reserved)).toBe(true);
    const stored = Object.values(delta).filter((v): v is string => typeof v === "string");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toContain("SYNTHETIC_access_token");
    expect(stored[0]).toContain("SYNTHETIC_refresh_token");
  });

  it("every credential value in either file is synthetic: the client secret where the files carry it, and each value of the stored credential", () => {
    const text = raw(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke1.native.json") + raw(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke2.native.json");
    const secrets = [...text.matchAll(/"(clientSecret|client_secret)"\s*:\s*"([^"]*)"/g)].map((m) => m[2]);
    expect(secrets.length).toBeGreaterThan(0);
    for (const v of secrets) expect(v).toMatch(/^SYNTHETIC_/);
    const stored = Object.values(i2[0]?.actions?.stateDelta ?? {}).find((v): v is string => typeof v === "string")!;
    const cache = JSON.parse(stored) as Record<string, unknown>;
    for (const k of ["token", "refresh_token", "client_id"]) expect(cache[k]).toMatch(/^SYNTHETIC_/);
  });
});

describe("adk Google credential resume oauth-exchange: the facet's wire", () => {
  const i1 = load(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke1.native.json");
  const i2 = load(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke2.native.json");

  it("the resume's state.delta holds no reserved entry (an all-reserved map is the empty patch), and no emitted event holds a synthetic credential value", () => {
    const wire = [...fold(i1, "adk_cred_1"), ...fold(i2, "adk_cred_2")];
    const deltas = stateDeltas(wire);
    expect(deltas.length).toBeGreaterThan(0);
    for (const d of deltas) expect(Object.keys(d.patch ?? {}).filter(reserved)).toEqual([]);
    expect(stateDeltas(fold(i2, "adk_cred_2"))[0]?.patch).toEqual({});
    const text = JSON.stringify(wire);
    expect(SYNTHETIC.filter((v) => text.includes(v))).toEqual([]);
  });

  it("planted control: under a key that is not reserved, the same entry reaches state.delta with both tokens", () => {
    const planted = JSON.parse(JSON.stringify(i2)) as Native[];
    const delta = planted[0]!.actions!.stateDelta!;
    const key = Object.keys(delta).find((k) => typeof delta[k] === "string")!;
    delta["google_token_cache"] = delta[key];
    delete delta[key];
    const text = JSON.stringify(stateDeltas(fold(planted, "adk_cred_2")));
    expect(["SYNTHETIC_access_token", "SYNTHETIC_refresh_token"].filter((v) => text.includes(v))).toEqual(["SYNTHETIC_access_token", "SYNTHETIC_refresh_token"]);
  });
});

describe("adk confirmation batch credential-beside-gated: the facet's wire", () => {
  const i2 = load(ADK_CONFIRM_BATCH_DIR, "credential-beside-gated.invoke2.native.json");

  it("the resume's first event carries only a reserved entry, and its state.delta is the empty patch", () => {
    const keys = Object.keys(i2[0]?.actions?.stateDelta ?? {});
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every(reserved)).toBe(true);
    expect(stateDeltas(fold([i2[0]], "adk_batch_2")).map((d) => d.patch)).toEqual([{}]);
  });

  it("planted control: the same entry under a key that is not reserved is emitted", () => {
    const planted = JSON.parse(JSON.stringify(i2[0])) as Native;
    const delta = planted.actions!.stateDelta!;
    const [key] = Object.keys(delta);
    delta["auth_consumed"] = delta[key!];
    delete delta[key!];
    expect(stateDeltas(fold([planted], "adk_batch_2")).map((d) => d.patch)).toEqual([{ auth_consumed: true }]);
  });
});

const HASHES: Record<string, string> = {
  "oauth-exchange.invoke1.native.json": "d6614807150a1936",
  "oauth-exchange.invoke2.native.json": "cf0904b0b7bf438c",
};
