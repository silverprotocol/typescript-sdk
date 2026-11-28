/**
 * genai `FunctionResponse.parts` (the result's media) has no slot on a
 * `tool.done`. On the resolved arm it rides one provider-raw block, right
 * before that call's `tool.done`; a response without it maps exactly as
 * before, and a reserved-credential answer never takes the carry.
 */
import { describe, expect, it } from "vitest";
import { type JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
type Ev = { type: string; [k: string]: unknown };

const INV = "inv-fr";
const call = (calls: Obj[]): Obj => ({
  invocationId: INV,
  author: "helper",
  id: "ev-call",
  content: { role: "model", parts: calls.map((functionCall) => ({ functionCall })) },
  finishReason: "STOP",
});
const responses = (frs: Obj[]): Obj => ({
  invocationId: INV,
  author: "helper",
  id: "ev-response",
  content: { role: "user", parts: frs.map((functionResponse) => ({ functionResponse })) },
});
const final: Obj = {
  invocationId: INV,
  author: "helper",
  id: "ev-final",
  content: { role: "model", parts: [{ text: "Done." }] },
  finishReason: "STOP",
};

const PARTS: JsonValue[] = [
  { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=", displayName: "chart.png" }, mediaProcessing: "STATIC" },
  { fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/report.pdf" } },
];

function run(natives: Obj[]): Ev[] {
  const n = createAdkNormalizer({ invokeId: "fr" });
  return [...natives.flatMap((e) => n.push(e)), ...n.flush()] as Ev[];
}
const oneCall = (fr: Obj): Obj[] => [call([{ name: "lookup", id: "call-1", args: { q: "x" } }]), responses([fr]), final];
const base: Obj = { id: "call-1", name: "lookup", response: { ok: true } };
const isRaw = (e: Ev): boolean => e.type === "content.block" && (e["block"] as Obj)["type"] === "provider-raw";
const rawBlocks = (out: Ev[]): unknown[] => out.filter(isRaw).map((e) => e["block"]);
/** The events with the carry's block removed and seq renumbered: what the same run yields without it. */
const withoutCarry = (out: Ev[]): Ev[] => out.filter((e) => !isRaw(e)).map((e, i) => ({ ...e, seq: i }));

describe("FunctionResponse parts on the resolved arm", () => {
  it("ride one provider-raw block, verbatim, with the response's id and name, right before its tool.done", () => {
    const out = run(oneCall({ ...base, parts: PARTS }));
    expect(rawBlocks(out)).toEqual([
      { type: "provider-raw", vendor: "google", raw: { functionResponse: { id: "call-1", name: "lookup", parts: PARTS } } },
    ]);
    const i = out.findIndex(isRaw);
    expect(out[i + 1]?.type).toBe("tool.done");
    expect(out[i + 1]?.["toolCallId"]).toBe("call-1");
  });

  it("the rest of the run is the run without them (mirror)", () => {
    expect(withoutCarry(run(oneCall({ ...base, parts: PARTS })))).toEqual(run(oneCall(base)));
  });

  it("a response without them emits no provider-raw block (negative control)", () => {
    expect(rawBlocks(run(oneCall(base)))).toEqual([]);
  });

  it("a response's scheduling or willContinue, without parts, maps exactly as before: no provider-raw block", () => {
    const extras: Obj[] = [{ scheduling: "SILENT" }, { willContinue: false }, { scheduling: "WHEN_IDLE", willContinue: true }];
    for (const extra of extras) {
      expect(run(oneCall({ ...base, ...extra })), JSON.stringify(extra)).toEqual(run(oneCall(base)));
    }
  });

  it("an empty parts array still rides: it is a native value, not an absent one", () => {
    expect(rawBlocks(run(oneCall({ ...base, parts: [] })))).toEqual([
      { type: "provider-raw", vendor: "google", raw: { functionResponse: { id: "call-1", name: "lookup", parts: [] } } },
    ]);
  });

  it("a null-id response carries id null and its block precedes the minted id's tool.done", () => {
    const natives = [call([{ name: "lookup", args: { q: "x" } }]), responses([{ name: "lookup", id: null, response: { ok: true }, parts: PARTS }]), final];
    const out = run(natives);
    expect(rawBlocks(out)).toEqual([
      { type: "provider-raw", vendor: "google", raw: { functionResponse: { id: null, name: "lookup", parts: PARTS } } },
    ]);
    const start = out.find((e) => e.type === "tool.start");
    expect(out[out.findIndex(isRaw) + 1]?.["toolCallId"]).toBe(start?.["toolCallId"]);
  });

  it("an id-less response carries no id key", () => {
    const natives = [call([{ name: "lookup", args: { q: "x" } }]), responses([{ name: "lookup", response: { ok: true }, parts: PARTS }]), final];
    expect(rawBlocks(run(natives))).toEqual([
      { type: "provider-raw", vendor: "google", raw: { functionResponse: { name: "lookup", parts: PARTS } } },
    ]);
  });

  it("two responses in one event: each block precedes its own tool.done", () => {
    const natives = [
      call([{ name: "a", id: "c-a", args: {} }, { name: "b", id: "c-b", args: {} }]),
      responses([{ id: "c-a", name: "a", response: { ok: 1 }, parts: PARTS }, { id: "c-b", name: "b", response: { ok: 2 }, parts: [] }]),
      final,
    ];
    const order = run(natives)
      .filter((e) => e.type === "tool.done" || isRaw(e))
      .map((e) => (e.type === "tool.done" ? `done:${String(e["toolCallId"])}` : `raw:${String((((e["block"] as Obj)["raw"] as Obj)["functionResponse"] as Obj)["id"])}`));
    expect(order).toEqual(["raw:c-a", "done:c-a", "raw:c-b", "done:c-b"]);
  });

  it("a reserved-credential answer never takes the carry", () => {
    const natives = [
      call([{ name: "adk_request_credential", id: "cred-1", args: {} }]),
      responses([{ id: "cred-1", name: "adk_request_credential", response: { ok: true }, parts: [{ inlineData: { mimeType: "text/plain", data: "c2VjcmV0" } }] }]),
      final,
    ];
    const out = run(natives);
    expect(rawBlocks(out)).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("c2VjcmV0");
  });

  it("an ADK AuthCredential inside the carried parts is reduced, as on every provider-raw carry", () => {
    const cred: JsonValue = { authType: "oauth2", oauth2: { clientId: "cid-1", accessToken: "SECRET-AT", refreshToken: "SECRET-RT" } };
    const raw = rawBlocks(run(oneCall({ ...base, parts: [{ inlineData: { mimeType: "text/plain", data: "aGk=" } }, cred] })));
    expect(raw).toHaveLength(1);
    expect(JSON.stringify(raw)).toContain('"aGk="');
    expect(JSON.stringify(raw)).not.toContain("SECRET");
  });

  it("a response with parts and no name keeps its tool.done, and so does its named sibling; its block carries no name key", () => {
    const natives = [
      call([{ name: "a", id: "c-a", args: {} }, { name: "b", id: "c-b", args: {} }]),
      responses([{ id: "c-a", response: { ok: 1 }, parts: PARTS }, { id: "c-b", name: "b", response: { ok: 2 } }]),
      final,
    ];
    const out = run(natives);
    expect(out.filter((e) => e.type === "error")).toEqual([]);
    expect(out.filter((e) => e.type === "tool.done").map((e) => e["toolCallId"])).toEqual(["c-a", "c-b"]);
    expect(rawBlocks(out)).toEqual([{ type: "provider-raw", vendor: "google", raw: { functionResponse: { id: "c-a", parts: PARTS } } }]);
  });

  it("with scheduling and willContinue beside the parts, the block holds the parts only", () => {
    for (const extra of [{ scheduling: "WHEN_IDLE", willContinue: true }, { scheduling: "SILENT" }, { willContinue: false }] as Obj[]) {
      expect(rawBlocks(run(oneCall({ ...base, parts: PARTS, ...extra }))), JSON.stringify(extra)).toEqual([
        { type: "provider-raw", vendor: "google", raw: { functionResponse: { id: "call-1", name: "lookup", parts: PARTS } } },
      ]);
    }
  });

  it("an ADK AuthCredential nested inside a part is reduced in place, the part's other members kept", () => {
    const cred: JsonValue = { authType: "oauth2", oauth2: { clientId: "cid-2", accessToken: "SECRET-NESTED-AT", refreshToken: "SECRET-NESTED-RT" } };
    const part: JsonValue = { inlineData: { mimeType: "text/plain", data: "aGk=" }, meta: { cred } };
    const out = run(oneCall({ ...base, parts: [part] }));
    expect(JSON.stringify(out)).not.toContain("SECRET-NESTED");
    expect(rawBlocks(out)).toEqual([
      {
        type: "provider-raw",
        vendor: "google",
        raw: { functionResponse: { id: "call-1", name: "lookup", parts: [{ inlineData: { mimeType: "text/plain", data: "aGk=" }, meta: { cred: { authType: "oauth2", oauth2: { clientId: "cid-2" } } } }] } },
      },
    ]);
  });

  it("the block is its own copy: changing the native after push, or one emitted block, changes no other value", () => {
    const parts: JsonValue[] = [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }];
    const fr: Obj = { ...base, parts };
    const n = createAdkNormalizer({ invokeId: "fr" });
    const first = [...oneCall(fr).flatMap((e) => n.push(e)), ...n.flush()] as Ev[];
    const snapshot = JSON.stringify(rawBlocks(first));
    const inline = (parts[0] as Obj)["inlineData"] as Obj;
    inline["data"] = "CHANGED";
    expect(JSON.stringify(rawBlocks(first))).toBe(snapshot);
    const blockParts = (((rawBlocks(first)[0] as Obj)["raw"] as Obj)["functionResponse"] as Obj)["parts"] as Obj[];
    ((blockParts[0] as Obj)["inlineData"] as Obj)["data"] = "ALSO-CHANGED";
    expect(JSON.stringify(rawBlocks(run(oneCall({ ...base, parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }))))).toBe(snapshot);
  });

  it("the fold keeps the block in the result's message beside the tool result", () => {
    const out = run(oneCall({ ...base, parts: PARTS }));
    const r = new Reducer();
    for (const e of out) r.push(e as never);
    const blocks = r.result().messages.flatMap((m) => m.content);
    expect(blocks.some((b) => b.type === "provider-raw" && JSON.stringify(b).includes('"gs://bucket/report.pdf"'))).toBe(true);
    expect(blocks.some((b) => b.type === "tool-result" && b.toolCallId === "call-1")).toBe(true);
  });
});
