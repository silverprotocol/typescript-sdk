// The same scene on each framework: the model calls a tool that pays, and the framework waits for a yes.
// `events`: what the framework streams. `pause`: what its converter reads. Hand-written.
import { HOST_ASK } from "@silverprotocol/core";

type Raw = Record<string, unknown>;
const usage = { input_tokens: 1, output_tokens: 1 };
const input = { a: 1 };

const claudeFrame = (type: string, uuid: string, more: Raw): Raw => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
const claudeCall = { id: "c1", name: "mcp__app__pay", input };

const item = { type: "function_call", id: "fc1", callId: "c1", name: "pay", arguments: '{"a":1}', status: "completed" };
const wire = { type: "function_call", id: "fc1", call_id: "c1", name: "pay", arguments: '{"a":1}', status: "completed" };
const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });

const adkEvent = (id: string, part: Raw, more: Raw = {}): Raw => ({ invocationId: "i", id, author: "a", content: { role: "model", parts: [part] }, ...more });
const adkCall = { id: "c1", name: "pay", args: input };
const adkEvents = [
  adkEvent("e1", { functionCall: adkCall }),
  adkEvent("e2", { functionCall: { id: "k1", name: "adk_request_confirmation", args: { originalFunctionCall: adkCall, toolConfirmation: { hint: "Pay?", confirmed: false } } } }, { longRunningToolIds: ["k1"] }),
];

const vercelCall = { type: "tool-call", toolCallId: "c1", toolName: "pay", input };
const total = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

const piUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const piReply = (content: Raw[]): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: piUsage, stopReason: "toolUse", timestamp: 1 });
const piCall = { type: "toolCall", id: "c1", name: "pay", arguments: input };
const piAsk = { askId: "a1", kind: "approval", toolCallId: "c1", message: "Pay?" };
const piResult = { role: "toolResult", toolCallId: "c1", toolName: "pay", content: [{ type: "text", text: "Waiting" }], isError: true, timestamp: 1 };

export const NATIVES: { readonly [name: string]: { readonly events: readonly unknown[]; pause(): unknown } } = {
  claude: {
    events: [
      claudeFrame("assistant", "u1", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", ...claudeCall }], stop_reason: null, usage } }),
      claudeFrame("result", "r1", { subtype: "success", is_error: false, result: "", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", deferred_tool_use: claudeCall, usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] }),
    ],
    pause: () => ({ type: "parked", sessionId: "s1", inputIds: ["in1"], call: { ...claudeCall } }),
  },
  openai: {
    events: [
      raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }),
      raw({ type: "response.output_item.added", output_index: 0, item: { ...wire, arguments: "" } }),
      raw({ type: "response.output_item.done", output_index: 0, item: wire }),
      raw({ type: "response.completed", response: { id: "r1", status: "completed", model: "m", output: [wire], usage: { ...usage, total_tokens: 2 } } }),
      { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: item } },
      { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem: item, toolName: "pay" } },
    ],
    pause: () => {
      const pay = { type: "function", name: "pay", description: "", parameters: {}, strict: true, needsApproval: async () => true, isEnabled: async () => true, invoke: async () => "paid" };
      const waits = { type: "tool_approval_item", rawItem: item, toolName: "pay", agent: { name: "A", tools: [pay] } };
      return { getInterruptions: () => [waits], approve() {}, reject() {}, addInput() {}, history: [], _context: {}, _lastTurnResponse: { responseId: "r1" } }; // the reply above
    },
  },
  adk: { events: adkEvents, pause: () => ({ id: "session", events: structuredClone(adkEvents) }) },
  vercel: {
    events: [
      { type: "start" }, { type: "start-step", request: {}, warnings: [] }, vercelCall,
      { type: "tool-approval-request", approvalId: "a1", toolCall: vercelCall },
      { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "t", usage: total, response: { id: "r", modelId: "m", timestamp: "2026-01-01T00:00:00.000Z" } },
      { type: "finish", finishReason: "tool-calls", rawFinishReason: "t", totalUsage: total },
    ],
    pause: () => ({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ ...vercelCall }, { type: "tool-approval-request", approvalId: "a1", toolCallId: "c1" }] }] }),
  },
  pi: {
    // Pi has no approval of its own: the app asks, and leaves the modes to the option.
    events: [
      { type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: piReply([]) }, { type: "message_end", message: piReply([piCall]) },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "pay", args: input }, { type: HOST_ASK, ask: piAsk },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "pay", result: { content: piResult.content, terminate: true }, isError: true },
      { type: "message_start", message: piResult }, { type: "message_end", message: piResult }, { type: "turn_end", message: piReply([piCall]), toolResults: [piResult] }, { type: "agent_end", messages: [] },
    ],
    pause: () => [{ ask: { ...piAsk }, toolCall: piCall, assistantMessage: piReply([piCall]) }],
  },
};
