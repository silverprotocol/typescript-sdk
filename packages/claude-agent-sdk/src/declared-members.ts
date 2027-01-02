/**
 * declared-members.ts: the members that the SDK's types declare on the messages
 * this package passes on whole or in part. Claude Code also sends members that
 * no type declares, and their names can't be known beforehand, so such a member
 * is read as an event nobody can read. The lists are those of the SDK versions
 * this package was tested with; a member missing here is cleaned, not lost.
 */
import { type JsonValue, publicNames } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const EVERY = "type subtype uuid session_id parent_tool_use_id timestamp written_at";
const USAGE = "total_tokens tool_uses duration_ms";
const TASK = "task_id run_id tool_use_id task_type subagent_type description parent_task_id ambient skip_transcript";
const TURN = "user_message_uuid user_message_uuids resume_reason";

/** Per kind: its own members (after "+" those no type declares, which failure-words.ts reads by name), and those of a member that is an object or a list of objects. */
const DECLARED: { readonly [kind: string]: { readonly own: string; readonly in?: { readonly [member: string]: string } } } = {
  assistant: { own: `message error request_id ${TURN} resumed_from_incomplete_thinking supersedes aborted agent_id subagent_type task_description context_usage usage_report + api_error api_error_code api_error_params local_command_source local_command_run local_command_outcome` },
  user: { own: "message isSynthetic isReplay tool_use_result priority origin shouldQuery client_composed pasted_content inline_pastes file_attachments agent_id subagent_type task_description + tool_result_meta" },
  stream_event: { own: `event ttft_ms ${TURN}` },
  auth_status: { own: "isAuthenticating output error" },
  tool_use_summary: { own: "summary preceding_tool_use_ids" },
  prompt_suggestion: { own: "suggestion" },
  conversation_reset: { own: "new_conversation_id trigger user_message_uuid" },
  status: { own: "status permissionMode compact_result compact_error" },
  model_refusal_fallback: {
    own: "trigger direction scope original_model fallback_model request_id api_refusal_category api_refusal_explanation retracted_message_uuids refused_user_message_uuid content",
  },
  model_refusal_no_fallback: { own: "original_model request_id api_refusal_category api_refusal_explanation refused_user_message_uuid content" },
  local_command_output: { own: "content" },
  hook_progress: { own: "hook_id hook_name hook_event stdout stderr output" },
  hook_response: { own: "hook_id hook_name hook_event stdout stderr output exit_code outcome" },
  task_started: { own: `${TASK} is_backgrounded spawn_depth workflow_name prompt` },
  task_progress: { own: `${TASK} usage last_tool_name summary`, in: { usage: USAGE } },
  task_updated: { own: "task_id run_id patch", in: { patch: "status description end_time total_paused_ms error is_backgrounded" } },
  task_notification: { own: `${TASK} status reason output_file summary usage duration_ms resource_links + failure`, in: { usage: USAGE } },
  background_tasks_changed: { own: "tasks", in: { tasks: `${TASK} start_time` } },
  thinking_tokens: { own: "estimated_tokens estimated_tokens_delta user_message_uuid" },
  notification: { own: "key text priority color timeout_ms" },
  files_persisted: { own: "files failed processed_at", in: { files: "filename file_id", failed: "filename error" } },
  memory_recall: { own: "mode memories", in: { memories: "path scope content" } },
  mirror_error: { own: "error key", in: { key: "projectKey sessionId subpath" } },
  informational: { own: "content level tool_use_id prevent_continuation tag" },
  permission_denied: { own: "tool_name tool_use_id agent_id decision_reason_type decision_reason message" },
  session_writes_lost: { own: "error_code lost transcript_session_ids" },
};

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));
const KINDS = new Map(
  Object.entries(DECLARED).map(([kind, d]) => [kind, { own: names(`${EVERY} ${d.own}`), in: new Map(Object.entries(d.in ?? {}).map(([member, list]) => [member, names(list)])) }]),
);

/** Whether this version knows the kind of this frame. */
export const isKnownKind = (frame: Json): boolean => frame["type"] === "result" || KINDS.has(String(frame["type"] === "system" ? frame["subtype"] : frame["type"]));

/** `o` with `read` over each member that is not in `known`, and its name read for the whole of `o`; undefined takes it out. `o` itself where nothing changes. */
export function readUndeclared(o: Json, known: ReadonlySet<string>, read: (name: string, v: JsonValue) => JsonValue | undefined): Json {
  let changed = false;
  const nameOf = publicNames(o);
  const members: [string, JsonValue][] = [];
  for (const [k, v] of Object.entries(o)) {
    const isKnown = known.has(k);
    const [name, next] = isKnown ? [k, v] : [nameOf(k), read(k, v)];
    if (next !== v || name !== k) changed = true;
    if (next !== undefined) members.push([name, next]);
  }
  return changed ? Object.fromEntries(members) : o;
}

/** `frame` with `read` over each member its kind does not declare. A kind without a list comes back as it is. */
export function readUndeclaredMembers(frame: Json, read: (name: string, v: JsonValue) => JsonValue | undefined): Json {
  const kind = frame["type"] === "system" ? frame["subtype"] : frame["type"];
  const declared = typeof kind === "string" ? KINDS.get(kind) : undefined;
  if (declared === undefined) return frame;
  const outer = readUndeclared(frame, declared.own, read);
  if (declared.in.size === 0) return outer;
  return Object.fromEntries(
    Object.entries(outer).map(([k, v]): [string, JsonValue] => {
      const inner = declared.in.get(k);
      const one = (x: JsonValue): JsonValue => (inner !== undefined && isObject(x) ? readUndeclared(x, inner, read) : x);
      return [k, inner === undefined ? v : Array.isArray(v) ? v.map(one) : one(v)];
    }),
  );
}

const PART = names("type text citations cache_control");
const DEFERRED = names("id name input");
const NOTE = names("id non_execution_kind refused_by mcp_error_source remedy");
const REMEDY = names("kind message details");
/** What of a subagent's report is the conversation's. */
const OF_THE_TASK = names("content prompt description");

/** The same for what a mapped message passes on whole: the text parts of a user message, `diagnostics`, and a result's
 *  account of its run, Claude Code's notes on a tool result, and its report on a subagent. A deferred call's `input`
 *  and any other tool's result are content, and stay. */
export function readPassedOn(frame: Json, read: (name: string, v: JsonValue) => JsonValue | undefined): Json {
  const over = (o: Json, by: { readonly [member: string]: (v: JsonValue) => JsonValue | undefined }): Json => {
    if (!Object.keys(by).some((k) => Object.hasOwn(o, k))) return o;
    return readUndeclared(o, new Set(Object.keys(o).filter((k) => !Object.hasOwn(by, k))), (k, v) => by[k]?.(v));
  };
  switch (frame["type"]) {
    case "assistant":
      return over(frame, { message: (m) => (isObject(m) ? over(m, { diagnostics: (v) => read("diagnostics", v) }) : m) });
    case "user": {
      const part = (p: JsonValue): JsonValue => (isObject(p) && p["type"] === "text" ? readUndeclared(p, PART, read) : p);
      const note = (n: JsonValue): JsonValue =>
        isObject(n) ? over(readUndeclared(n, NOTE, read), { remedy: (r) => (isObject(r) ? readUndeclared(r, REMEDY, read) : r) }) : n;
      return over(frame, {
        message: (m) => (isObject(m) ? over(m, { content: (c) => (Array.isArray(c) ? c.map(part) : c) }) : m),
        tool_result_meta: (v) => (Array.isArray(v) ? v.map(note) : read("tool_result_meta", v)),
        tool_use_result: (v) => (isObject(v) && typeof v["agentId"] === "string" ? readUndeclared(v, OF_THE_TASK, read) : v),
      });
    }
    case "result":
      return over(frame, {
        subagent_stats: (v) => read("subagent_stats", v),
        origin: (v) => read("origin", v),
        deferred_tool_use: (v) => (isObject(v) ? readUndeclared(v, DEFERRED, read) : v),
      });
    default:
      return frame;
  }
}
