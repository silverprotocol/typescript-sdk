/**
 * Members with a credential, and the settings of a hosted server or container, leave every value
 * that is carried as it came: in an event of an unknown kind and in a known one.
 */
import { describe, expect, it } from "vitest";
import { type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };

const KEY = "Fake7739";
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: Json, rest: Json = {}): Json => ({ type: "run_item_stream_event", name, item: { rawItem, ...rest } });
const created = raw({ type: "response.created", response: { id: "r1" } });
const done = (response: Json = {}): Json => raw({ type: "response.completed", response: { id: "r1", output: [], ...response } });
const failed = (error: Json): Json => raw({ type: "response.failed", response: { id: "r1", error } });
const hosted = (name: string, own: Json): Json => item("tool_called", { type: "hosted_tool_call", id: "h1", name, status: "completed", providerData: { type: name, ...own } });
const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };

/** One member each, as a header, a setting, or what a server or container is configured with. */
const MEMBERS: Json[] = [
  { authorization: KEY }, { Authorization: KEY }, { "Proxy-Authorization": KEY }, { api_key: KEY }, { apiKey: KEY }, { "x-api-key": KEY }, { access_token: KEY }, { accessToken: KEY },
  { refresh_token: KEY }, { idToken: KEY }, { auth_token: KEY }, { bearerToken: KEY }, { session_token: KEY }, { client_secret: KEY }, { secretKey: KEY }, { private_key: KEY }, { password: KEY }, { passwd: KEY },
  { Cookie: KEY }, { "set-cookie": [KEY] }, { nested: [{ headers: { authorization: KEY } }] },
  { tool: { type: "mcp", server_label: "s", server_url: `https://s.example/${KEY}`, authorization: KEY, headers: { a: KEY } } },
  { options: { serverLabel: "s", serverUrl: `https://s.example/${KEY}`, headers: { a: KEY } } },
  { network_policy: { type: "allowlist", domain_secrets: [{ domain: "d", name: "n", value: KEY }] } },
];

/** Every place that carries a value as it came, with the member among its own. */
const PLACES: [string, (m: Json) => Json[]][] = [
  ["an event of an unknown kind", (m) => [{ type: "later", keep: 1, ...m }]],
  ["a run item of an unknown name", (m) => [created, item("later", { type: "x", ...m }, m)]],
  ["a part of a message", (m) => [{ type: "raw_model_stream_event", data: { type: "response_done", response: { id: "c1", output: [{ type: "message", role: "assistant", content: [{ type: "audio", ...m }] }] } } }]],
  ["an annotation", (m) => [created, raw({ type: "response.output_text.delta", item_id: "m1", delta: "D" }), done(), item("message_output_created", { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "D", providerData: { annotations: [{ type: "later", ...m }] } }] })]],
  ["the details of a usage", (m) => [created, done({ usage: { ...usage, input_tokens_details: { by_kind: m, ...m } } })]],
  ["the notice of a failed reply", (m) => [created, failed({ code: "x", message: "m", misalignment: { detailed_explanation: "e", ...m } })]],
  ["the error of a failed reply", (m) => [created, failed({ code: "x", message: "m", ...m })]],
  ["the error of a hosted call", (m) => [created, done(), hosted("mcp_call", { error: { type: "http_error", message: "m", ...m } })]],
  ["the action of a hosted call", (m) => [created, done(), hosted("web_search_call", { action: { type: "search", query: "q", ...m } })]],
  ["the caller of a call", (m) => [created, done(), item("tool_called", { type: "shell_call", id: "i1", callId: "c1", action: { commands: [], ...m }, caller: { type: "program", callerId: "p", ...m } })]],
  ["a patch", (m) => [created, done(), item("tool_called", { type: "apply_patch_call", id: "i1", callId: "c1", operation: { type: "delete_file", path: "a", ...m } })]],
  ["a computer action", (m) => [created, done(), item("tool_called", { type: "computer_call", id: "i1", callId: "c1", action: { type: "click", ...m } })]],
  ["a computer result", (m) => [created, done(), item("tool_output", { type: "computer_call_result", callId: "c1", output: { type: "computer_screenshot", data: "AAAA" }, providerData: { acknowledgedSafetyChecks: [{ id: "s", ...m }] } })]],
  ["a tool that a search listed", (m) => [created, done(), item("tool_search_called", { type: "tool_search_call", id: "t1", callId: "s1", arguments: {} }), item("tool_search_output_created", { type: "tool_search_output", id: "o1", callId: "s1", status: "completed", tools: [{ type: "namespace", tools: [{ type: "function", name: "f", ...m }], ...m }] })]],
  ["a result of a search with no call", (m) => [created, item("tool_search_output_created", { type: "tool_search_output", id: "o1", status: "completed", tools: [], ...m })]],
  ["a part of a result with no call", (m) => [created, item("tool_output", { type: "function_call_result", callId: "none", name: "f", status: "completed", output: [{ type: "input_image", image: "https://a.example/i.png", providerData: m }] })]],
  ["a part of a new kind in a result that failed", (m) => [created, item("tool_output", { type: "function_call_result", callId: "none", name: "f", status: "incomplete", output: [{ type: "odd", ...m }] })]],
  ["an approval answer with no request", (m) => [created, done(), hosted("mcp_approval_response", { approve: true, ...m })]],
];

function run(natives: Json[]): { events: string; stored: string } {
  const n = createOpenaiNormalizer({ invokeId: "i", carryCost: true, carryToolList: true, carryOriginal: true });
  const events = [...natives.flatMap((native) => n.push(native)), ...n.flush()];
  const view = new Reducer();
  for (const event of events) view.push(event);
  return { events: JSON.stringify(events), stored: JSON.stringify(view.result()) };
}

describe("what is carried as it came holds no credential that has a name", () => {
  it.each(PLACES)("%s", (_, natives) => {
    for (const member of MEMBERS) {
      const { events, stored } = run(natives(member));
      expect(events, JSON.stringify(member)).not.toContain(KEY);
      expect(stored, JSON.stringify(member)).not.toContain(KEY);
    }
  });

  it("other members stay, and so does a property of a schema with such a name", () => {
    const schema = { type: "object", properties: { password: { type: "string" }, api_key: { type: "string" } }, required: ["password", "api_key"] };
    const native = { type: "later", keep: "K", tokens: 3, key: "k", password: null, tools: [{ type: "function", name: "f", parameters: schema }] };
    const n = createOpenaiNormalizer({ invokeId: "i", carryCost: true, carryToolList: true, carryOriginal: true });
    expect(n.push(native)[0]).toMatchObject({ native });
  });
});
