/** A part of a kind that this version does not know, in what a tool gave back: it goes out whole. In MCP's form, the sign of
 *  a connected server, it loses keys; elsewhere it goes out as the tool gave it. */
import { type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const KEY = "AIzaSyD-MADEUP0123456789012345678901234";
const NEW: Obj = { zzNew: { rows: [1, null, { deep: "x" }], apiKey: "made-up", note: `with ${KEY}`, error: "the tool's own words" } };
const CLEAN: Obj = { zzNew: { rows: [1, null, { deep: "x" }], note: "with [removed]", error: "the tool's own words" } };
const MEDIA: Obj = { inlineData: { data: "AAAA", mimeType: "image/png" } };
const sent = (functionResponse: Obj, before: Obj[] = []) => {
  const n = createAdkNormalizer({ invokeId: "v" });
  const ev = (part: Obj): Obj => ({ invocationId: "i", author: "a", content: { role: "user", parts: [part] } });
  return [...before, ev({ functionCall: { id: "c", name: "f", args: {} } }), ev({ functionResponse: { id: "c", name: "f", ...functionResponse } })].flatMap((e) => n.push(e));
};
const raw = (out: ReturnType<typeof sent>): unknown[] => out.flatMap((e) => (e.type === "content.block" ? [Reflect.get(Object(e.block), "raw")] : []));
const notices = (out: ReturnType<typeof sent>): unknown[] => out.flatMap((e) => (e.type === "ext.google.unparsed" ? [Reflect.get(e, "name")] : []));

describe("a part of a new kind", () => {
  it.each([
    ["alone", [NEW], [NEW]],
    ["between known ones", [MEDIA, NEW, MEDIA, NEW], [MEDIA, NEW, MEDIA, NEW]],
    ["beside what is no part", [5, NEW, {}, "x", NEW], [NEW, NEW]],
  ])("in the parts of the response, %s", (_name, parts, expected) => {
    const out = sent({ response: { ok: 1 }, parts });
    const [block] = raw(out);
    expect(block).toMatchObject({ functionResponse: { id: "c", name: "f" } });
    const kept = (block as { functionResponse: { parts: Obj[] } }).functionResponse.parts.filter((part) => part !== null && typeof part === "object" && Object.keys(part).length > 0);
    expect(kept).toEqual(expected);
    expect(notices(out).filter((name) => String(name).includes("zzNew"))).toEqual([]);
  });
  it.each<[string, Obj]>([
    ["an error", { error: "x" }],
    ["an MCP server's", { isError: true, content: [] }],
    ["a report of the retry plugin's", { response_type: "ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN", error_type: "E", error_details: "x", reflection_guidance: "y", retry_count: 1 }],
    ["one of ADK's own tools'", { status: "ERROR", error_details: "x" }],
  ])("beside a failure, %s: without known forms of keys, as the rest of a failed result", (_name, response) => {
    const bytes = "AAECAwQF".repeat(20);
    const out = JSON.stringify(sent({ response, parts: [NEW, { inlineData: { data: bytes, mimeType: "image/png", displayName: `a ${KEY}` } }, { fileData: { fileUri: "https://files.example/a?signature=abc", mimeType: "x/y" } }] }));
    expect(out).not.toContain(KEY);
    for (const kept of [`"note":"with [removed]"`, `"apiKey":"[removed]"`, bytes, "https://files.example/a?signature=[removed]", `"displayName":"a [removed]"`]) expect(out).toContain(kept);
  });
  it("a new member of a known part is no part: there the notice stays", () => {
    const out = sent({ response: { ok: 1 }, parts: [{ inlineData: { data: "AAAA", mimeType: "image/png", newer: 1 } }] });
    expect(notices(out)).toEqual(["functionResponse.parts.inlineData.newer"]);
  });
  it("in the content of an MCP server's result", () => {
    const [done] = sent({ response: { content: [{ type: "text", text: "Hi." }, { type: "zzNew", ...NEW }] } }).filter((e) => e.type === "tool.done");
    expect(done).toMatchObject({ content: [{ type: "text", text: "Hi." }, { type: "provider-raw", raw: { type: "zzNew", ...CLEAN } }] });
  });
  it("a tool's ordinary answer stays as the tool gave it", () => {
    const response: Obj = { content: [{ title: "x", apiKey: "made-up" }] };
    expect(JSON.stringify(sent({ response }))).toContain(JSON.stringify(response["content"]).slice(1, -1));
  });
});
