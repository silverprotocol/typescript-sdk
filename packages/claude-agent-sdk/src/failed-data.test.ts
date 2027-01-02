// What a failed tool gives in data, with `carryErrorText`: read like its words, and no member is lost.
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

const inBase64 = (type: string, v: string): string => `data:${type};base64,${btoa(v)}`;

function dataOf(structuredContent: JsonValue, isError = true): JsonValue | undefined {
  const n = createClaudeNormalizer({ carryErrorText: true });
  const at = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const evs = [
    ...n.push({ type: "assistant", ...at, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "t1", name: "mcp__app__look", input: {} }], stop_reason: null, usage } }),
    ...n.push({ type: "user", ...at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: isError, content: "see" }] }, tool_use_result: { content: "see", structuredContent } }),
    ...n.flush(),
  ];
  return evs.flatMap((e) => (e.type === "tool.done" ? [e.structuredContent] : []))[0];
}

describe("the data of a failed tool", () => {
  it("keeps other names, in their order", () => {
    const data = { "@types/node": 1, "ann@shop.example": 2, "50%": 3, "https://shop.example/@ann": 4, a: 5 };
    const read = dataOf(data);
    expect(JSON.stringify(read)).toBe(JSON.stringify(data));
    expect(Object.keys(read ?? {})).toHaveLength(Object.keys(data).length);
  });
  it("keeps a picture and a file of text as they came", () => {
    const picture = { file: inBase64("image/png", "\x89PNG\0bytes"), text: inBase64("text/plain", "see https://shop.example/a"), url: inBase64("image/png", "\x89PNG\0") };
    expect(dataOf(picture)).toEqual(picture);
  });
  it("keeps a file in lines", () => {
    const line = "QUJDabc0".repeat(8);
    const file = Array.from({ length: 1000 }, (_, i) => (i === 7 ? line.toLowerCase() : line)).join("\n");
    expect(dataOf({ file })).toEqual({ file });
  });
  it("has a long file of text once for the limit, also where it stands in a member that nobody declared", () => {
    const long = `data:text/plain,${"word ".repeat(120_000)}`;
    expect(dataOf({ a: long, b: [long] })).toEqual({ a: long, b: [long] });
    const n = createClaudeNormalizer({ carryOriginal: true });
    const message = { id: "m1", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "x" }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
    expect(JSON.stringify([...n.push({ type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, error: "server_error", api_error_params: { later_member: long }, message }), ...n.flush()])).toContain(long);
  });
  it("has a secret taken out that the name of its member tells of, and keeps every member and count", () => {
    expect(dataOf({ user: "ann", password: "word", list: [{ token: "word", api_key: ["a", "b"], note: "kept" }] })).toEqual({ user: "ann", password: "[removed]", list: [{ token: "[removed]", api_key: ["[removed]", "[removed]"], note: "kept" }] });
    const data = { max_tokens: 9, token: 512, password: 0, secret: { note: "kept" }, api_key: null, fields: ["id", "password"], pwd: "/srv/app" };
    expect(dataOf(data)).toEqual(data);
  });
  it("is as the tool gave it if the tool worked", () => {
    const data = { page: { url: "https://shop.example/a", file: inBase64("text/plain", "see a") }, password: "word", list: [{ token: "word" }] };
    expect(dataOf(data, false)).toEqual(data);
  });
});

describe("the data of a failed tool on Anthropic's servers", () => {
  const FAILED: readonly (readonly [string, JsonValue])[] = [
    ["web_fetch_tool_result", { type: "web_fetch_tool_result_error", error_code: "unavailable", later: { note: "kept" }, password: "a word of its own" }],
    ["code_execution_tool_result", { type: "code_execution_result", stdout: "", stderr: "x", return_code: 1, content: [], later: { note: "kept" }, token: "a word of its own" }],
  ];
  it.each(FAILED)("is read like any other, and keeps every member: %s", (type, content) => {
    const n = createClaudeNormalizer({ carryErrorText: true });
    const block = { type, tool_use_id: "srvtoolu_1", content, beside: { page: "https://shop.example/a", password: "a word of its own" } };
    const message = { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "x", input: {} }, block], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
    const out = JSON.stringify([...n.push({ type: "assistant", uuid: "u1", session_id: "s1", parent_tool_use_id: null, message }), ...n.flush()]);
    expect(out).not.toContain("a word of its own");
    expect(out).toContain(JSON.stringify({ note: "kept" }));
    expect(out).toContain(JSON.stringify({ page: "https://shop.example/a" }).slice(0, -1));
    expect(out).toContain('"tool_use_id":"srvtoolu_1"');
  });
});

describe("the links of a task", () => {
  const linksOf = (status: string): string => {
    const n = createClaudeNormalizer();
    const at = { type: "system", uuid: "u1", session_id: "s1", task_id: "k1", tool_use_id: "t1" };
    const resource_links = [{ type: "resource_link", uri: "https://files.example/a", name: "a", _meta: { token: "a word of its own" } }];
    return JSON.stringify([...n.push({ ...at, subtype: "task_started", description: "d" }), ...n.push({ ...at, subtype: "task_notification", status, summary: "done", output_file: "", resource_links }), ...n.flush()]);
  };
  it("are read like the data of a failed tool, unless it completed", () => {
    for (const status of ["failed", "stopped"]) expect(linksOf(status)).toContain('"_meta":{"token":"[removed]"}');
    expect(linksOf("completed")).toContain('"_meta":{"token":"a word of its own"}');
  });
});

it("a tool that asks others keeps what it gave if it worked", () => {
  const n = createClaudeNormalizer({ carryErrorText: true });
  const at = { uuid: "u1", session_id: "s1", parent_tool_use_id: null };
  const ask = (is_error: boolean): string => {
    const id = is_error ? "t2" : "t1";
    const message = { id: `m_${id}`, type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name: "AnotherTool", input: {} }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
    return JSON.stringify([...n.push({ type: "assistant", ...at, message }), ...n.push({ type: "user", ...at, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error, content: "see" }] }, tool_use_result: { content: "see", structuredContent: { row: { token: "a word of its own" } } } })]);
  };
  expect(ask(false)).toContain("a word of its own");
  expect(ask(true)).not.toContain("a word of its own");
});
