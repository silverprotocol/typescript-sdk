// What a tool said that ran at the provider and failed: no key goes out, whatever the kind, and a success stays as it came.
import type { JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";
const LINE: string = "1.0";
type Json = { [k: string]: JsonValue };
const KEY = `sk-ant-api03-${"FAKE".repeat(7)}`, NAMED = "FAKEsecretVALUE77", HOST = "internal-host.example";
const WORDS = `connect to ${HOST} failed: ${KEY} password=${NAMED}`;
const FIXED = "The tool call failed. Details are not shown.";
const options = (list: Json[]): Json[] => list;
const u = { input_tokens: 1, output_tokens: 1 };
const bad = (type: string, more: Json = {}) => ({ type, error_code: "unavailable", error_message: WORDS, ...more });
type Kind = [name: string, use: string, tool: string, failed: Json, good: Json];
const KINDS: Kind[] = [
  ["MCP, blocks", "mcp_tool_use", "x", { type: "mcp_tool_result", is_error: true, content: [{ type: "text", text: WORDS }] }, { type: "mcp_tool_result", is_error: false, content: [{ type: "text", text: WORDS }] }],
  ["MCP, one text", "mcp_tool_use", "x", { type: "mcp_tool_result", is_error: true, content: WORDS }, { type: "mcp_tool_result", is_error: false, content: WORDS }],
  ["web search", "server_tool_use", "web_search", { type: "web_search_tool_result", content: bad("web_search_tool_result_error") }, { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://a.example/?token=abcdef0123456789", title: "t", encrypted_content: `E${KEY}`, page_age: null }] }],
  ["web fetch", "server_tool_use", "web_fetch", { type: "web_fetch_tool_result", content: bad("web_fetch_tool_result_error") }, { type: "web_fetch_tool_result", content: { type: "web_fetch_result", url: "https://a.example", content: { type: "document", source: { type: "text", media_type: "text/plain", data: WORDS } } } }],
  ["code execution", "server_tool_use", "code_execution", { type: "code_execution_tool_result", content: bad("code_execution_tool_result_error") }, { type: "code_execution_tool_result", content: { type: "code_execution_result", stdout: WORDS, stderr: "", return_code: 0, content: [] } }],
  ["file editor", "server_tool_use", "text_editor_code_execution", { type: "text_editor_code_execution_tool_result", content: bad("text_editor_code_execution_tool_result_error") }, { type: "text_editor_code_execution_tool_result", content: { type: "text_editor_code_execution_view_result", file_type: "text", content: WORDS } }],
  ["tool search", "server_tool_use", "tool_search_tool_regex", { type: "tool_search_tool_result", content: bad("tool_search_tool_result_error") }, { type: "tool_search_tool_result", content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "a" }] } }],
];
const run = (use: string, tool: string, result: Json, mode: string, options: Json) => {
  const parent = mode === "in a subagent" ? "c1" : null;
  const blocks: Json[] = [{ type: use, id: "s1", name: tool, input: {}, ...(use === "mcp_tool_use" ? { server_name: "s" } : {}) }, { ...result, tool_use_id: "s1" }];
  const message = (content: Json[]) => ({ id: "m", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage: u });
  const event = (e: Json) => ({ type: "stream_event", uuid: "e", session_id: "s", parent_tool_use_id: parent, event: e });
  const stream = mode === "streamed" ? [event({ type: "message_start", message: message([]) }), ...blocks.flatMap((b, index) => [event({ type: "content_block_start", index, content_block: b }), event({ type: "content_block_stop", index })]), event({ type: "message_stop" })] : [];
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  return [...[...stream, { type: "assistant", uuid: "a", session_id: "s", parent_tool_use_id: parent, message: message(blocks) }].flatMap((f) => n.push(f)), ...n.flush()].map((e): Json => JSON.parse(JSON.stringify(e)));
};
const shown = (evs: Json[]) => evs.flatMap((e) => (e["type"] === "tool.done" ? [e["content"]] : e["type"] === "content.block" ? [e["block"]] : []));
const ALL = { carryOriginal: true, carryDiagnostics: true, carryAgentInstructions: true, carrySessionSettings: true, carryAccountState: true, carryToolList: true, carryCost: true, carrySummary: true };

describe.each(KINDS)("%s", (_, use, tool, failed, good) => {
  describe.each(["whole", "streamed", "in a subagent"])("%s", (mode) => {
    it("a failure tells no key, with any option", () => {
      for (const o of options(LINE === "1.0" ? [{}, ALL, { carryErrorText: true }, { ...ALL, carryErrorText: true }] : [{}])) {
        const out = JSON.stringify(run(use, tool, failed, mode, o));
        expect(out).not.toContain(KEY);
        expect(out).not.toContain(NAMED);
      }
    });
    it("a failure by default: the fixed sentence on 1.0, the words without keys on 0.12", () => {
      const out = JSON.stringify(shown(run(use, tool, failed, mode, {})));
      if (LINE === "1.0") {
        expect(out).not.toContain(HOST);
        expect(out).toContain(FIXED);
      } else expect(out).toContain(HOST);
      if (LINE === "1.0") expect(JSON.stringify(run(use, tool, failed, mode, { carryErrorText: true }))).toContain(HOST);
    });
    it("a failure stands once, and still says that it is one", () => {
      const evs = run(use, tool, failed, mode, {});
      expect(shown(evs)).toHaveLength(1);
      if (use === "mcp_tool_use") expect(evs.find((e) => e["type"] === "tool.done")).toMatchObject({ outcome: "error", isError: true });
      else expect(JSON.stringify(shown(evs))).toContain('"error_code":"unavailable"');
    });
    it("CONTROL: a success goes out untouched", () => {
      const [out] = shown(run(use, tool, good, mode, {}));
      if (use === "mcp_tool_use") expect(out).toEqual([{ type: "text", text: WORDS }]);
      else expect(out).toMatchObject({ raw: { ...good, tool_use_id: "s1" } });
    });
  });
});
it.each(["whole", "streamed", "in a subagent"])("a kind that nobody knows gives nothing of a failure, %s", (mode) => {
  const failed = { type: "later_tool_result", content: bad("later_tool_result_error", { detail: { why: [WORDS] } }) };
  for (const o of options(LINE === "1.0" ? [{}, { carryOriginal: true }] : [{}])) {
    const out = JSON.stringify(run("server_tool_use", "later", failed, mode, o));
    expect(out).not.toContain(KEY);
    expect(out).not.toContain(NAMED);
    if (LINE === "1.0") expect(out).not.toContain(HOST);
  }
});
const NAMES = ["encrypted_content", "encryptedContent", "signature", "thoughtSignature", "thought_signature", "encrypted_stdout", "encrypted_index", "encryptedLater"];
const ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const SHAPES = [`sk-ant-api03-${"RXZlcnkgc2VhbGVk".repeat(20)}==`, `Eo-sk-${ALPHABET}0123456789/AIzaSyA0123456789${ALPHABET.slice(0, 23)}==`, "RXZlcnkgc2VhbGVkIHZhbHVlIGdvZXMgYmFjayBieXRlIGZvciBieXRl"];
/** Every name with one sealed value, and the block that holds them, for each shape. */
const sealedIn = (shape: string): Json => Object.fromEntries(NAMES.map((name) => [name, shape]));
const count = (out: string, s: string) => out.split(s).length - 1;
describe.each(SHAPES)("a sealed value, %s", (shape) => {
  const sealed = sealedIn(shape);
  const holders: [string, Json][] = [
    ["an error object", { type: "code_execution_tool_result", content: { ...bad("code_execution_tool_result_error"), ...sealed, nested: [{ ...sealed, why: WORDS }] } }],
    ["a command that ended with an error", { type: "code_execution_tool_result", content: { type: "encrypted_code_execution_result", return_code: 1, stderr: WORDS, ...sealed, content: [{ ...sealed }] } }],
    ["a command that ended well", { type: "code_execution_tool_result", content: { type: "encrypted_code_execution_result", return_code: 0, stderr: "", ...sealed, content: [{ ...sealed }] } }],
  ];
  it.each(holders)("stays byte for byte in %s", (_, block) => {
    for (const mode of ["whole", "streamed", "in a subagent"]) for (const o of options(LINE === "1.0" ? [{}, { carryErrorText: true }] : [{}])) {
      const out = JSON.stringify(shown(run("server_tool_use", "code_execution", block, mode, o)));
      expect(count(out, shape)).toBe(NAMES.length * 2);
      if (JSON.stringify(block).includes(WORDS)) for (const secret of [KEY, NAMED]) expect(out).not.toContain(secret);
    }
  });
  it("stays in a result marked as failed whose words stay, and goes where one sentence stands for the whole", () => {
    const list: Json[] = [{ type: "text", text: WORDS }, { type: "document", ...sealed }];
    for (const o of options(LINE === "1.0" ? [{}, { carryErrorText: true }] : [{}])) {
      const out = JSON.stringify(shown(run("server_tool_use", "web_fetch", { is_error: true, type: "web_fetch_tool_result", content: list }, "whole", o)));
      expect(out).not.toContain(KEY);
      expect(count(out, shape)).toBe(LINE === "1.0" && !("carryErrorText" in o) ? 0 : NAMES.length);
    }
  });
});
describe("a command that the service ran", () => {
  it.each([[1, false], [0, true]])("that ends with %i: known keys stay %s, the words stay", (return_code, stays) => {
    const out = JSON.stringify(run("server_tool_use", "bash_code_execution", { type: "bash_code_execution_tool_result", content: { type: "bash_code_execution_result", stdout: WORDS, stderr: WORDS, return_code, content: [] } }, "whole", {}));
    expect(out.includes(KEY)).toBe(stays);
    expect(out).toContain(HOST);
  });
});
describe("a key in the result of a call that ran at the provider", () => {
  const FAILS: Json[] = [{ error_code: "unavailable" }, { return_code: 1 }];
  // Made up, and put together here so that no scan takes them for real ones.
  const LETTERS = "abcdefghijklmnopqrstuvwxyz";
  const KEYS = [`sk-ant-api03-${LETTERS}0123456789ABCD`, `AIzaSyA0123456789${LETTERS.slice(0, 22)}`, `sk-ant-api03-${LETTERS}0123456789ABCD==`];
  it.each([...NAMES, "encrypted_password", "encryptedApiKey"])("does not go out, case %#", (name) => {
    for (const before of ["", "login failed for "]) for (const key of KEYS) for (const more of FAILS) {
      const type = "error_code" in more ? "code_execution_tool_result_error" : "encrypted_code_execution_result";
      const value = `${before}${key}`;
      const block = { type: "code_execution_tool_result", content: { type, ...more, [name]: value, list: [{ [name]: value }], deep: { [name]: { text: value, [name]: [value] } } } };
      for (const mode of ["whole", "streamed", "in a subagent"]) for (const o of options(LINE === "1.0" ? [{}, { carryErrorText: true }] : [{}])) expect(JSON.stringify(run("server_tool_use", "code_execution", block, mode, o)), `${name}, ${mode}: ${value}`).not.toContain(key.replace(/=+$/, ""));
    }
  });
  it("does not go out either where the words of a failure stay", () => {
    for (const name of NAMES) for (const key of KEYS) for (const o of options(LINE === "1.0" ? [{}, { carryErrorText: true }] : [{}])) expect(JSON.stringify(run("server_tool_use", "web_fetch", { type: "web_fetch_tool_result", is_error: true, content: [{ type: "document", [name]: key }] }, "whole", o)), name).not.toContain(key.replace(/=+$/, ""));
  });
});
