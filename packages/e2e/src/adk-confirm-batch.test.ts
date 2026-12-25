/**
 * The ADK mixed confirmation batch engine fixtures (fixtures/adk-confirm-batch,
 * adk-confirm-batch-fixtures.gen.test.ts: the real @google/adk engine at the
 * e2e pin over a stub model).
 *
 * What the engine streams when one model response calls a tool that requires
 * confirmation beside a tool that runs: ONE functionResponse event for the
 * batch, in which the waiting call's response is the engine's pending literal,
 * with an empty requestedToolConfirmations on that event; then the
 * confirmation request event, whose requestedToolConfirmations names the
 * waiting call. The resume's first event is the confirmed call's real result.
 *
 * This file pins the bytes and the stream facts only, not a facet's reading.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FunctionTool } from "@google/adk";
import { describe, expect, it } from "vitest";

const ADK_CONFIRM_BATCH_DIR = join(import.meta.dirname, "..", "fixtures", "adk-confirm-batch");

/** The engine's stand-in for a call that waits on a confirmation. */
const PENDING = "This tool call requires confirmation, please approve or reject.";

type Part = {
  text?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
};
type Ev = {
  author?: string;
  content?: { parts?: Part[] };
  actions?: { requestedToolConfirmations?: Record<string, unknown>; requestedAuthConfigs?: Record<string, unknown>; skipSummarization?: boolean };
  longRunningToolIds?: string[];
};

const FILES = {
  "gated-beside-plain.invoke1.native.json": "",
  "gated-beside-plain.invoke2.native.json": "",
  "credential-beside-gated.invoke1.native.json": "",
  "credential-beside-gated.invoke2.native.json": "",
};
const raw = (name: string): string => readFileSync(join(ADK_CONFIRM_BATCH_DIR, name), "utf8");
const load = (name: string): Ev[] => JSON.parse(raw(name)) as Ev[];
const parts = (e: Ev): Part[] => e.content?.parts ?? [];
const responses = (e: Ev) => parts(e).flatMap((p) => (p.functionResponse === undefined ? [] : [p.functionResponse]));
const calls = (e: Ev) => parts(e).flatMap((p) => (p.functionCall === undefined ? [] : [p.functionCall]));
const keys = (o: Record<string, unknown> | undefined) => Object.keys(o ?? {});

describe("adk confirmation batch engine fixtures: the set and the engine", () => {
  it("the fixture set is complete (non-vacuity)", () => {
    expect(readdirSync(ADK_CONFIRM_BATCH_DIR).filter((f) => f.endsWith(".native.json")).sort()).toEqual(Object.keys(FILES).sort());
    for (const f of Object.keys(FILES)) expect(load(f).length).toBeGreaterThan(0);
  });

  // Asks the installed engine's own confirmation gate, so neither the version
  // under test nor the file that holds the text matters (check-fixture-drift.mjs
  // is the gate that compares the installed version with the verified one).
  it("the pending literal is the pinned engine's own text", async () => {
    let ran = false;
    const requests: unknown[] = [];
    const gated = new FunctionTool({ name: "delete_file", description: "d", requireConfirmation: true, execute: () => { ran = true; return "ran"; } });
    const toolContext = { actions: {}, requestConfirmation: (r: unknown) => { requests.push(r); } } as unknown as Parameters<typeof gated.runAsync>[0]["toolContext"];
    expect(await gated.runAsync({ args: {}, toolContext })).toEqual({ error: PENDING });
    expect(requests).toHaveLength(1);
    expect(ran).toBe(false);
  });

  it("no file carries the host's placeholder key or a rejection code; the literal is found where it is (planted control)", () => {
    const banned = (text: string) => ["SEED_api_key_value", "CONFIRMATION_REJECTED"].filter((n) => text.includes(n));
    const all = Object.keys(FILES).map(raw);
    for (const text of all) expect(banned(text)).toEqual([]);
    expect(all.filter((t) => t.includes(PENDING))).toHaveLength(2);
    const planted = raw("gated-beside-plain.invoke1.native.json").replace(JSON.stringify(PENDING), JSON.stringify(PENDING) + ', "error_code": "CONFIRMATION_REJECTED"');
    expect(banned(planted)).toEqual(["CONFIRMATION_REJECTED"]);
  });
});

describe("adk confirmation batch engine fixture gated-beside-plain", () => {
  const i1 = load("gated-beside-plain.invoke1.native.json");
  const i2 = load("gated-beside-plain.invoke2.native.json");

  it("one model response calls both tools", () => {
    expect(calls(i1[0]!).map((c) => [c.name, c.id])).toEqual([
      ["delete_file", "call-delete"],
      ["list_files", "call-list"],
    ]);
  });

  it("one functionResponse event holds both results: the waiting call's is the pending literal, and the event carries no confirmation request", () => {
    const withResults = i1.filter((e) => responses(e).length > 0);
    expect(withResults).toHaveLength(1);
    const batch = withResults[0]!;
    expect(responses(batch).map((r) => [r.name, r.id, r.response])).toEqual([
      ["delete_file", "call-delete", { error: PENDING }],
      ["list_files", "call-list", { files: ["a.txt", "b.txt"] }],
    ]);
    expect(keys(batch.actions?.requestedToolConfirmations)).toEqual([]);
    expect(batch.actions?.skipSummarization).toBeUndefined();
  });

  it("the next event, the invoke's last, is the confirmation request for the waiting call", () => {
    const at = i1.findIndex((e) => responses(e).length > 0);
    expect(at + 2).toBe(i1.length);
    const ask = i1[at + 1]!;
    const [call] = calls(ask);
    expect(calls(ask)).toHaveLength(1);
    expect(call).toMatchObject({ name: "adk_request_confirmation", args: { originalFunctionCall: { id: "call-delete", name: "delete_file" } } });
    expect(keys(ask.actions?.requestedToolConfirmations)).toEqual(["call-delete"]);
    expect(ask.actions?.skipSummarization).toBe(true);
    expect(ask.longRunningToolIds).toEqual([call!.id]);
  });

  it("the resume's first event is the confirmed call's result; the run then answers", () => {
    expect(responses(i2[0]!).map((r) => [r.name, r.id, r.response])).toEqual([["delete_file", "call-delete", { deleted: true }]]);
    expect(i2.slice(1).flatMap((e) => parts(e).map((p) => p.text))).toEqual(["Done."]);
  });
});

describe("adk confirmation batch engine fixture credential-beside-gated", () => {
  const i1 = load("credential-beside-gated.invoke1.native.json");
  const i2 = load("credential-beside-gated.invoke2.native.json");

  it("one model response calls both tools; the credential request comes before the batch's results", () => {
    expect(calls(i1[0]!).map((c) => [c.name, c.id])).toEqual([
      ["read_mail", "call-mail"],
      ["delete_file", "call-delete"],
    ]);
    const cred = i1.findIndex((e) => calls(e).some((c) => c.name === "adk_request_credential"));
    const batch = i1.findIndex((e) => responses(e).length > 0);
    expect(cred).toBeGreaterThan(0);
    expect(cred).toBeLessThan(batch);
    expect(calls(i1[cred]!)[0]).toMatchObject({ args: { function_call_id: "call-mail" } });
  });

  it("one functionResponse event holds both results, carries the credential request's config and no confirmation request; the confirmation request is the invoke's last event", () => {
    const withResults = i1.filter((e) => responses(e).length > 0);
    expect(withResults).toHaveLength(1);
    const batch = withResults[0]!;
    expect(responses(batch).map((r) => [r.name, r.id, r.response])).toEqual([
      ["read_mail", "call-mail", { status: "pending auth" }],
      ["delete_file", "call-delete", { error: PENDING }],
    ]);
    expect(keys(batch.actions?.requestedAuthConfigs)).toEqual(["call-mail"]);
    expect(keys(batch.actions?.requestedToolConfirmations)).toEqual([]);
    const ask = i1.at(-1)!;
    expect(calls(ask).map((c) => c.name)).toEqual(["adk_request_confirmation"]);
    expect(keys(ask.actions?.requestedToolConfirmations)).toEqual(["call-delete"]);
    expect(i1.indexOf(ask)).toBe(i1.indexOf(batch) + 1);
  });

  it("the resume returns each call's real result, the credential call's first; the run then answers", () => {
    expect(i2.slice(0, 2).map((e) => responses(e).map((r) => [r.name, r.id, r.response]))).toEqual([
      [["read_mail", "call-mail", { messages: ["hello"] }]],
      [["delete_file", "call-delete", { deleted: true }]],
    ]);
    expect(i2.slice(2).flatMap((e) => parts(e).map((p) => p.text))).toEqual(["Done."]);
  });

  it("the resume's first event records the consumed credential answer in stateDelta, under one key the engine reserves (adk-google-credentials.test.ts reads it through the facet)", () => {
    const delta = (i2[0] as { actions?: { stateDelta?: Record<string, unknown> } }).actions?.stateDelta ?? {};
    expect(Object.entries(delta)).toEqual([[expect.stringMatching(/^__adk_internal_/), true]]);
  });
});

describe("adk confirmation batch engine fixtures: bytes", () => {
  it("each file's sha256 (first 16 hex) is pinned", () => {
    const got = Object.fromEntries(Object.keys(FILES).map((f) => [f, createHash("sha256").update(raw(f)).digest("hex").slice(0, 16)]));
    expect(got).toEqual(HASHES);
  });
});

const HASHES: Record<string, string> = {
  "credential-beside-gated.invoke1.native.json": "dde01faa2f83049f",
  "credential-beside-gated.invoke2.native.json": "fbaf3bf05677bae6",
  "gated-beside-plain.invoke1.native.json": "935ad581de74ebfd",
  "gated-beside-plain.invoke2.native.json": "51c77af9b996205c",
};
