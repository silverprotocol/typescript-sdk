/** An address without a login stays byte for byte in the text of a failed call and in a model's name, in every package. */
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { describe, expect, it } from "vitest";

const ADDRESSES = [
  "https://[::1]:8080/x?u=me@b.example",
  "https://a.example/auth?client_id=x&redirect_uri=http://localhost:8080&login_hint=me@mail.example",
  "https://a.example/auth?audience=https://api.example.com&state=a@b",
  "https://a.example/auth?redirect_uri=myapp://callback&login_hint=me@b.example",
  "https://a.example/auth?state=https%3A%2F%2Fb.example%7Cme%40c.example",
  "https://a.example/auth?state=r%3Dhttps%3A%2F%2Fb.example%26u%3Dme%40c.example",
  "https://a.example/@scope/pkg",
];
type Push = { push(native: never): unknown[]; flush(): unknown[] };
const run = (n: Push, natives: unknown[]): string => JSON.stringify([...natives.flatMap((x) => n.push(x as never)), ...n.flush()]);
const usage = { input_tokens: 1, output_tokens: 1 };
const claude = (content: unknown[], model = "m") => ({ type: "assistant", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model, content, stop_reason: null, usage } });
const openai = (event: unknown) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const adk = (parts: unknown[], more = {}) => ({ id: "e", timestamp: 1, invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const pi = (content: unknown[], model = "m") => ({ role: "assistant", api: "x", provider: "x", model, content, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 1 });
const step = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];

const FAILED: Record<string, (text: string) => string> = {
  "claude-agent-sdk": (text) =>
    run(createClaudeNormalizer({ invokeId: "i", carryErrorText: true }) as Push, [claude([{ type: "tool_use", id: "c", name: "Bash", input: {} }]), { type: "user", uuid: "u2", session_id: "s", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c", is_error: true, content: text }] } }]),
  "openai-agents": (text) =>
    run(createOpenaiNormalizer({ invokeId: "i", carryErrorText: true }) as Push, [
      openai({ type: "response.created", response: { id: "r" } }),
      openai({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "" } }),
      openai({ type: "response.function_call_arguments.done", item_id: "f", arguments: "{}" }),
      { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", name: "t", status: "incomplete", output: { type: "text", text } } } },
    ]),
  "google-adk": (text) => run(createAdkNormalizer({ invokeId: "i", carryErrorText: true }) as Push, [adk([{ functionCall: { id: "c", name: "t", args: {} } }]), adk([{ functionResponse: { id: "c", name: "t", response: { error: text } } }])]),
  "vercel-ai": (text) => run(createVercelNormalizer({ invokeId: "i", carryErrorText: true }) as Push, [...step, { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }, { type: "tool-error", toolCallId: "c", toolName: "t", input: {}, error: new Error(text) }]),
  pi: (text) =>
    run(createPiNormalizer({ invokeId: "i", carryErrorText: true }) as Push, [
      { type: "agent_start" }, { type: "turn_start" },
      { type: "message_start", message: pi([]) }, { type: "message_end", message: pi([{ type: "toolCall", id: "c", name: "t", arguments: {} }]) },
      { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} },
      { type: "tool_execution_end", toolCallId: "c", toolName: "t", result: { content: [{ type: "text", text }], details: {} }, isError: true },
    ]),
};
const MODEL: Record<string, (name: string) => string> = {
  "claude-agent-sdk": (name) => run(createClaudeNormalizer({ invokeId: "i" }) as Push, [claude([{ type: "text", text: "x" }], name)]),
  "openai-agents": (name) => run(createOpenaiNormalizer({ invokeId: "i" }) as Push, [openai({ type: "response.created", response: { id: "r", model: name } }), openai({ type: "response.completed", response: { id: "r", model: name, output: [] } })]),
  "google-adk": (name) => run(createAdkNormalizer({ invokeId: "i" }) as Push, [adk([{ text: "x" }], { modelVersion: name })]),
  "vercel-ai": (name) => run(createVercelNormalizer({ invokeId: "i" }) as Push, [...step, { type: "text-start", id: "x" }, { type: "text-delta", id: "x", text: "x" }, { type: "text-end", id: "x" }, { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: {}, response: { id: "r", modelId: name, timestamp: new Date(0) } }, { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: {} }]),
  pi: (name) => run(createPiNormalizer({ invokeId: "i" }) as Push, [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: pi([], name) }, { type: "message_end", message: { ...pi([{ type: "text", text: "x" }], name), stopReason: "stop" } }]),
};

describe.each(Object.keys(FAILED))("%s", (name) => {
  it("in the text of a failed call", () => {
    for (const address of ADDRESSES) for (const text of [address, `could not open ${address} now`]) expect(FAILED[name]!(text)).toContain(text);
  });
  it("in a model's name", () => {
    for (const address of ADDRESSES) expect(MODEL[name]!(address)).toContain(address);
  });
});
