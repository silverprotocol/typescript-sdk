// Contract cases of §10 items 81 and 128: a result that only quotes a refusal is none, and the framework's own words about a
// failure go out on the host's choice alone. The kinds here are the common ones of each package, not its whole list.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, reduce } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { describe, expect, it } from "vitest";

type Raw = Record<string, unknown>;
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}
const REQUEST = "The request failed. Details are not shown.";
const TOOL = "The tool call failed. Details are not shown.";
const drive = (normalizer: Normalizer, natives: readonly unknown[]): AgEvent[] => JSON.parse(JSON.stringify([...natives.flatMap((one) => normalizer.push(one as never)), ...normalizer.flush()])) as AgEvent[];
const done = (events: readonly AgEvent[]): Raw[] => (events as unknown as Raw[]).filter((event) => event["type"] === "tool.done");

const usage = { input_tokens: 1, output_tokens: 1 };
const claude = (type: string, uuid: string, more: Raw): Raw => ({ type, uuid, session_id: "s", parent_tool_use_id: null, ...more });
const claudeCall = claude("assistant", "u1", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id: "c1", name: "f", input: {} }], stop_reason: null, usage } });
const claudeResult = (text: string, block: Raw, kind?: string): Raw => claude("user", "u2", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: text, ...block }] }, ...(kind === undefined ? {} : { tool_result_meta: [{ id: "c1", non_execution_kind: kind }] }) });
const claudeEnd = (more: Raw = {}): Raw => claude("result", "r", { subtype: "success", is_error: false, result: "Done.", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const adk = (id: string, content: Raw | undefined, more: Raw = {}): Raw => ({ invocationId: "inv", author: "agent", id, ...(content === undefined ? {} : { content }), ...more });
const adkCall = adk("e1", { role: "model", parts: [{ functionCall: { id: "c1", name: "f", args: {} } }] });
const adkResult = (response: Raw): Raw => adk("e2", { role: "user", parts: [{ functionResponse: { id: "c1", name: "f", response } }] });
const vercelCall: Raw[] = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", toolCallId: "c1", toolName: "f", input: {} }];
const piUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const piReply = (content: Raw[], stopReason: string, more: Raw = {}): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: piUsage, stopReason, timestamp: 1, ...more });
const piCall: Raw[] = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: piReply([], "toolUse") }, { type: "message_end", message: piReply([{ type: "toolCall", id: "c1", name: "f", arguments: {} }], "toolUse") }];
const piResult = (text: string, isError: boolean): Raw[] => {
  const result = { content: [{ type: "text", text }] };
  const message = { role: "toolResult", toolCallId: "c1", toolName: "f", ...result, isError, timestamp: 1 };
  return [{ type: "tool_execution_start", toolCallId: "c1", toolName: "f", args: {} }, { type: "tool_execution_end", toolCallId: "c1", toolName: "f", result, isError, durationMs: 1 }, { type: "message_start", message }, { type: "message_end", message }];
};
const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const openaiStart = raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } });

const REFUSED = "The user doesn't want to proceed with this tool use. Tool execution was not approved. Tool execution denied.";

describe("a result that only quotes a refusal", () => {
  type Kind = [string, () => Normalizer, unknown[], string];
  const kinds: Kind[] = [
    ["claude: it ran", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeCall, claudeResult(REFUSED, {})], "ok"],
    ["claude: it failed", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeCall, claudeResult(REFUSED, { is_error: true })], "error"],
    ["claude: it did not run for another reason", () => createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeCall, claudeResult(REFUSED, { is_error: true }, "some-other-kind")], "error"],
    ["adk: it ran", () => createAdkNormalizer({ invokeId: "i" }) as Normalizer, [adkCall, adkResult({ result: REFUSED })], "ok"],
    ["vercel: it ran", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelCall, { type: "tool-result", toolCallId: "c1", toolName: "f", input: {}, output: REFUSED }], "ok"],
    ["vercel: the provider ran it", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelCall.slice(0, 2), { type: "tool-call", toolCallId: "c1", toolName: "f", input: {}, providerExecuted: true }, { type: "tool-result", toolCallId: "c1", toolName: "f", input: {}, output: REFUSED, providerExecuted: true }], "ok"],
    ["vercel: it failed", () => createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelCall, { type: "tool-error", toolCallId: "c1", toolName: "f", input: {}, error: new Error(REFUSED) }], "error"],
    ["pi: it ran", () => createPiNormalizer({ invokeId: "i" }) as Normalizer, [...piCall, ...piResult(REFUSED, false)], "ok"],
    ["pi: it failed", () => createPiNormalizer({ invokeId: "i" }) as Normalizer, [...piCall, ...piResult(REFUSED, true)], "error"],
  ];
  it.each(kinds)("%s", (_name, make, natives, outcome) => {
    expect(done(drive(make(), natives)).map((event) => event["outcome"])).toEqual([outcome]);
  });
  it("control: with the framework's sign the same text is a refusal, and holds no member of an error", () => {
    const refused = [
      drive(createClaudeNormalizer({ invokeId: "i" }) as Normalizer, [claudeCall, claudeResult(REFUSED, { is_error: true }, "user-rejected"), claudeEnd({ permission_denials: [{ tool_name: "f", tool_use_id: "c1", tool_input: {} }] })]),
      drive(createVercelNormalizer({ invokeId: "i" }) as Normalizer, [...vercelCall, { type: "tool-output-denied", toolCallId: "c1", toolName: "f" }]),
    ];
    for (const events of refused) {
      expect(done(events)).toMatchObject([{ toolCallId: "c1", outcome: "denied" }]);
      for (const member of ["isError", "errorText", "errorCode"]) expect(done(events)[0]).not.toHaveProperty(member);
    }
  });
});

describe("the framework's words about a failure", () => {
  type Kind = [string, (carryErrorText: boolean) => Normalizer, (words: string) => unknown[]];
  const kinds: Kind[] = [
    ["claude, a run", (carryErrorText) => createClaudeNormalizer({ invokeId: "i", carryErrorText }) as Normalizer, (words) => [claudeEnd({ subtype: "error_during_execution", is_error: true, result: undefined, errors: [words] })]],
    ["openai, a reply", (carryErrorText) => createOpenaiNormalizer({ invokeId: "i", carryErrorText }) as Normalizer, (words) => [openaiStart, raw({ type: "response.failed", response: { id: "r1", status: "failed", model: "m", output: [], error: { code: "server_error", message: words }, usage: { ...usage, total_tokens: 2 } } })]],
    ["adk, a run", (carryErrorText) => createAdkNormalizer({ invokeId: "i", carryErrorText }) as Normalizer, (words) => [adk("e1", undefined, { errorCode: "INTERNAL", errorMessage: words })]],
    ["vercel, a run", (carryErrorText) => createVercelNormalizer({ invokeId: "i", carryErrorText }) as Normalizer, (words) => [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "error", error: new Error(words) }]],
    ["pi, a reply", (carryErrorText) => createPiNormalizer({ invokeId: "i", carryErrorText }) as Normalizer, (words) => {
      const message = piReply([], "error", { errorMessage: words });
      return [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message }, { type: "message_end", message }, { type: "turn_end", message, toolResults: [] }, { type: "agent_end", messages: [message] }];
    }],
  ];
  const [short, long] = ["PLANTED-a", 'PLANTED-"b"\\ and so much longer'];
  const swap = (value: unknown, words: string): unknown => JSON.parse(JSON.stringify(value), (_key, one: unknown) => (typeof one === "string" && one.includes(words) ? REQUEST : one)) as unknown;
  it.each(kinds)("%s: a fixed sentence by default, and the words on the host's choice", (_name, make, natives) => {
    const [first, second] = [drive(make(false), natives(short)), drive(make(false), natives(long))];
    expect(JSON.stringify(first)).not.toContain("PLANTED");
    expect(JSON.stringify(reduce(first).result)).not.toContain("PLANTED");
    expect(JSON.stringify(first)).toContain(REQUEST);
    expect(JSON.stringify(first)).not.toContain(TOOL);
    expect(second).toEqual(first);
    for (const words of [short, long]) {
      const carried = drive(make(true), natives(words));
      expect(JSON.stringify(carried)).toContain(JSON.stringify(words).slice(1, -1));
      expect(swap(carried, words)).toEqual(first);
    }
  });
});
