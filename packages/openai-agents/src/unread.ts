/**
 * What this package leaves out on purpose. Anything else without a place in our stream leaves a
 * short notice, `ext.openai.unparsed` (core's `unreadNotice`).
 */
import { type JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Native events of the OpenAI API that this package knows and doesn't send, by the `type` of the
 * event. What they hold comes with another event, or is a step on the way to it. Two kinds have no
 * place in our stream at all: audio, and the input of a custom tool call.
 *
 * @beta
 */
export const OPENAI_NOT_CARRIED: readonly string[] = [
  "keepalive",
  "response.queued",
  "response.in_progress",
  "response.content_part.added",
  "response.content_part.done",
  "response.output_text.annotation.added",
  "response.reasoning_summary_part.added",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.done",
  "response.reasoning_text.delta",
  "response.reasoning_text.done",
  "response.compaction.compacting",
  "response.file_search_call.in_progress",
  "response.file_search_call.searching",
  "response.file_search_call.completed",
  "response.web_search_call.in_progress",
  "response.web_search_call.searching",
  "response.web_search_call.completed",
  "response.code_interpreter_call.in_progress",
  "response.code_interpreter_call.interpreting",
  "response.code_interpreter_call.completed",
  "response.code_interpreter_call_code.delta",
  "response.code_interpreter_call_code.done",
  "response.image_generation_call.in_progress",
  "response.image_generation_call.generating",
  "response.image_generation_call.completed",
  "response.mcp_call.in_progress",
  "response.mcp_call.completed",
  "response.mcp_call.failed",
  "response.mcp_call_arguments.delta",
  "response.mcp_call_arguments.done",
  "response.mcp_list_tools.in_progress",
  "response.mcp_list_tools.completed",
  "response.mcp_list_tools.failed",
  "response.shell_call_command.added",
  "response.shell_call_command.delta",
  "response.shell_call_command.done",
  "response.shell_call_output_content.delta",
  "response.shell_call_output_content.done",
  "response.custom_tool_call_input.delta",
  "response.custom_tool_call_input.done",
  "response.audio.delta",
  "response.audio.done",
  "response.audio.transcript.delta",
  "response.audio.transcript.done",
];

/** Stream parts of an AI SDK model. Their content comes in the SDK's own events as well. */
const AI_SDK_PARTS: ReadonlySet<unknown> = new Set([
  "stream-start", "response-metadata", "text-start", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end",
  "reasoning-file", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "tool-result", "tool-approval-request",
  "file", "source", "custom", "finish", "error", "raw",
]);
/**
 * What has no place in AgJSON and is sent as it came, less what the package's options leave out: what it
 * is, and the event that carries it. The README has the same list.
 *
 * @beta
 */
export const OPENAI_CARRIED: readonly { kind: string; carrier: `ext.openai.${string}` }[] = Object.freeze([
  { kind: "token counts without a field", carrier: "ext.openai.usage-details" },
  { kind: "error event of the stream", carrier: "ext.openai.error" },
  { kind: "call given up at a handoff", carrier: "ext.openai.dropped-call" },
  { kind: "reply after its turn", carrier: "ext.openai.late-message" },
  { kind: "citations after their text", carrier: "ext.openai.late-citations" },
  { kind: "phase after its text", carrier: "ext.openai.late-phase" },
  { kind: "reasoning after its turn", carrier: "ext.openai.late-reasoning" },
]);

const NOT_CARRIED: ReadonlySet<unknown> = new Set(OPENAI_NOT_CARRIED);

/** Whether a model's event is one that this package knows and leaves out on purpose. */
export function isLeftOut(event: unknown): boolean {
  return isObject(event) && (NOT_CARRIED.has(event.type) || AI_SDK_PARTS.has(event.type) || (event.type === undefined && event.object === "chat.completion.chunk"));
}
