/**
 * declared-members.ts: the members that the SDK's types declare on the messages
 * this package passes on whole or in part. Claude Code also sends members that
 * no type declares, and their names can't be known beforehand, so such a member
 * is read as an event nobody can read. The lists are those of the SDK versions
 * this package was tested with. In a frame that goes out as it is, a member
 * missing here goes out by its name alone (see `knownMembers`).
 */
import { type JsonValue, type KnownMembers, publicNames } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const EVERY = "type subtype uuid session_id parent_tool_use_id timestamp written_at";
const USAGE = "total_tokens tool_uses duration_ms";
const TASK = "task_id run_id tool_use_id task_type subagent_type description parent_task_id ambient skip_transcript";
const TURN = "user_message_uuid user_message_uuids resume_reason";

/** Per kind: its own members (after "+" those no type declares, which failure-words.ts reads by name), and those of a member that is an object or a list of objects. */
const DECLARED: { readonly [kind: string]: { readonly own: string; readonly in?: { readonly [member: string]: string } } } = {
  assistant: { own: `message error request_id ${TURN} resumed_from_incomplete_thinking supersedes aborted agent_id subagent_type task_description context_usage usage_report + api_error api_error_code api_error_params local_command_source local_command_run local_command_outcome` },
  user: { own: "message isSynthetic isReplay tool_use_result priority origin shouldQuery client_composed pasted_content inline_pastes file_attachments agent_id subagent_type task_description + tool_result_meta isMeta isCompactSummary hook_feedback" },
  stream_event: { own: `event ttft_ms ${TURN}` },
  auth_status: { own: "isAuthenticating output error" },
  tool_use_summary: { own: "summary preceding_tool_use_ids" },
  prompt_suggestion: { own: "suggestion" },
  conversation_reset: { own: "new_conversation_id trigger user_message_uuid" },
  status: { own: "status permissionMode compact_result compact_error + compact_output_chars user_message_uuids" },
  model_refusal_fallback: {
    own: "trigger direction scope original_model fallback_model request_id api_refusal_category api_refusal_explanation retracted_message_uuids refused_user_message_uuid content",
  },
  model_refusal_no_fallback: { own: "original_model request_id api_refusal_category api_refusal_explanation refused_user_message_uuid content" },
  local_command_output: { own: "content" },
  hook_progress: { own: "hook_id hook_name hook_event stdout stderr output" },
  hook_response: { own: "hook_id hook_name hook_event stdout stderr output exit_code outcome" },
  task_started: { own: `${TASK} is_backgrounded spawn_depth workflow_name prompt + owned_by_subagent` },
  task_progress: { own: `${TASK} usage last_tool_name summary`, in: { usage: USAGE } },
  task_updated: { own: "task_id run_id patch", in: { patch: "status description end_time total_paused_ms error is_backgrounded" } },
  task_notification: { own: `${TASK} status reason output_file summary usage duration_ms resource_links + failure report_message_uuids summary_is_report owned_by_subagent`, in: { usage: USAGE } },
  background_tasks_changed: { own: "tasks", in: { tasks: `${TASK} start_time` } },
  thinking_tokens: { own: "estimated_tokens estimated_tokens_delta user_message_uuid" },
  permission_check_status: { own: "tool_use_id status" },
  command_lifecycle: { own: "command_uuid state + idle" },
  notification: { own: "key text priority color timeout_ms" },
  files_persisted: { own: "files failed processed_at", in: { files: "filename file_id", failed: "filename error" } },
  memory_recall: { own: "mode memories", in: { memories: "path scope content" } },
  mirror_error: { own: "error key", in: { key: "projectKey sessionId subpath" } },
  informational: { own: "content level tool_use_id prevent_continuation tag" },
  permission_denied: { own: "tool_name tool_use_id agent_id decision_reason_type decision_reason message" },
  init: {
    own: "agents apiKeySource betas claude_code_version cwd tools mcp_servers model permissionMode slash_commands terminal_slash_commands output_style skills plugins plugin_errors fast_mode_state fast_mode_disabled_reason effort view_mode capabilities + additional_directories analytics_disabled memory_paths messaging_socket_path original_cwd per_turn_effort_active product_feedback_disabled sandbox_enabled served_by_anthropic ultrathink_available ultrathink_typed_raises user_message_uuids",
    in: { mcp_servers: "name status source", plugins: "name path version source", plugin_errors: "plugin type message path managed_lock" },
  },
  commands_changed: { own: "commands", in: { commands: "name description argumentHint aliases builtin" } },
  rate_limit_event: {
    own: "rate_limit_info",
    in: { rate_limit_info: "status resetsAt rateLimitType utilization overageStatus overageResetsAt overageDisabledReason isUsingOverage overageInUse overageEnabled surpassedThreshold limitScope errorCode canUserPurchaseCredits hasChargeableSavedPaymentMethod" },
  },
  api_retry: { own: "attempt max_retries retry_delay_ms error_status error no_response usage_limit", in: { no_response: "waited_ms retry_wait_ms", usage_limit: "rate_limit_type resets_at" } },
  tool_progress: { own: "tool_use_id tool_name elapsed_time_seconds task_id heartbeat subagent_type subagent_retry description", in: { subagent_retry: "agent_id attempt max_retries retry_delay_ms error_status error_category" } },
  session_state_changed: { own: "state" },
  elicitation_complete: { own: "mcp_server_name elicitation_id" },
  session_writes_lost: { own: "error_code lost transcript_session_ids" },
};

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));
const KINDS = new Map(
  Object.entries(DECLARED).map(([kind, d]) => [kind, { own: names(`${EVERY} ${d.own}`), in: new Map(Object.entries(d.in ?? {}).map(([member, list]) => [member, names(list)])) }]),
);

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

/** Whether this version knows the kind of this frame. */
export const isKnownKind = (frame: Json): boolean => frame["type"] === "result" || KINDS.has(String(frame["type"] === "system" ? frame["subtype"] : frame["type"]));

/** What the model, a tool or the app put there, whatever its form. Everything else here is a plain value of Claude Code's. */
const CONTENT: ReadonlySet<string> = new Set(["message", "event", "tool_use_result", "resource_links", "pasted_content", "inline_pastes", "file_attachments", "tool_input", "input"]);
/** Any of these marks a message that Claude Code wrote (added-text.ts), also in a form that nobody knows, so none may get lost before it is read. */
const MARKS: ReadonlySet<string> = new Set(["isSynthetic", "isMeta", "isCompactSummary"]);
/** The members that hold a list of objects. */
const LISTS: ReadonlySet<string> = new Set(["tasks", "files", "failed", "memories", "mcp_servers", "plugins", "plugin_errors", "commands"]);
const all = (list: string | ReadonlySet<string>, more: { readonly [name: string]: KnownMembers } = {}): { [name: string]: KnownMembers } => ({
  ...Object.fromEntries([...(typeof list === "string" ? names(list) : list)].map((name) => [name, CONTENT.has(name) || MARKS.has(name) ? true : "plain"])),
  ...more,
});

/** The lists of one kind of frame, for core's filter. A kind without a list says of its members only which message it is. */
export function knownMembers(kind: string, frame: JsonValue = null): KnownMembers {
  const { own, in: inner } = KINDS.get(kind) ?? { own: names(EVERY), in: new Map<string, ReadonlySet<string>>() };
  const known = all(own);
  for (const [member, list] of inner) known[member] = LISTS.has(member) ? [all(list)] : all(list);
  for (const name of own) if (Object.hasOwn(RECORDS, name)) known[name] = RECORDS[name] ?? "plain";
  // A form that nobody can read stays whole here: its own reader says so.
  if (kind === "user" && isObject(frame) && isObject(frame["message"])) known["message"] = all(new Set(["role", ...MARKS]), { content: true });
  if (own.has("memory_paths")) known["memory_paths"] = all("auto team");
  if (own.has("hook_feedback")) known["hook_feedback"] = all("event text_at");
  if (own.has("failure")) known["failure"] = all("message details");
  if (own.has("rate_limit_info")) known["rate_limit_info"] = LIMITS;
  return known;
}

const SCOPE = all("display_name");
const MODEL_USE = all("inputTokens outputTokens thinkingTokens cacheReadInputTokens cacheCreationInputTokens cacheCreationEphemeral5mInputTokens cacheCreationEphemeral1hInputTokens webSearchRequests costUSD contextWindow maxOutputTokens canonicalModel provider costBasis");
/** The API's counts, as a subagent's report repeats them. */
const CACHE_WRITES = all("ephemeral_1h_input_tokens ephemeral_5m_input_tokens");
const COUNTS = all("input_tokens output_tokens cache_creation_input_tokens cache_read_input_tokens service_tier inference_geo speed", {
  server_tool_use: all("web_search_requests web_fetch_requests"),
  cache_creation: CACHE_WRITES,
  output_tokens_details: all("thinking_tokens"),
  iterations: [all("type model input_tokens output_tokens cache_creation_input_tokens cache_read_input_tokens", { cache_creation: CACHE_WRITES, output_tokens_details: all("thinking_tokens") })],
  fallback_credit: { status: all("type reason remove_to_redeem") },
});
const WINDOW = all("utilization resetsAt status surpassedThreshold");
const LIMITS = all("status resetsAt rateLimitType utilization overageStatus overageResetsAt overageDisabledReason isUsingOverage overageInUse overageEnabled surpassedThreshold dailyCapPaused rateLimitGraceActive limitScope errorCode canUserPurchaseCredits hasChargeableSavedPaymentMethod", {
  unifiedWindows: { five_hour: WINDOW, seven_day: WINDOW, seven_day_overage_included: WINDOW },
  overagePeriodMonthly: all("utilization"),
  overagePeriodChannel: all("utilization"),
  memberSpendLimit: all("period"),
});
const SESSION = all("total_cost_usd total_api_duration_ms total_duration_ms total_lines_added total_lines_removed");
const REPORT = {
  rate_limits: {
    limits: [all("kind group percent resets_at severity is_active", { scope: { model: SCOPE, surface: SCOPE } })],
    extra_usage: all("is_enabled monthly_limit used_credits utilization currency"),
  },
} satisfies KnownMembers;
const STATS = all("spawned started_in_background max_depth spawned_by_subagents completed failed", {
  requested: all("background foreground unset"),
  killed: all("parent user system"),
  refused: all("depth_limit concurrency_limit budget"),
});
/**
 * The objects of Claude Code's or the API's that go out whole beside a message, a tool's result or a run. The names are
 * those of the SDK's types, of the API's, and what recorded runs hold beyond them.
 */
const RECORDS: { readonly [name: string]: KnownMembers } = {
  stop_details: all("type category explanation recommended_model fallback_has_prefill_claim fallback_credit_token", { resumption: all("type token"), fallbacks: [all("model fallback_credit_token")] }),
  diagnostics: { cache_miss_reason: all("type cache_missed_input_tokens") },
  api_error_params: all(
    "effort provider remedy media media_reason plan_limit_line stream_cut_line largest_part cut hold_wording hold_admin_required hold_url launcher_helper refusal body_kind server_message own_words context_full",
    { rate_limit_info: LIMITS },
  ),
  context_usage: all("model total_tokens raw_max_tokens percentage", {
    over_limit: all("tokens_over kind"),
    categories: [all("id name tokens kind")],
    mcp_tools: [all("name server_name tokens")],
    memory_files: [all("path type tokens")],
    agents: [all("agent_type source tokens")],
    skills: [all("name source plugin_name tokens")],
  }),
  origin: all("kind server from fromMode name fromSession senderTaskId body verifiedPeerPid subkind fireReason runId producer taskKind"),
  deferred_tool_use: all("id name", { input: true }),
  tool_result_meta: [
    all("id non_execution_kind call_ended user_feedback refused_by mcp_error_source input_invalid input_changed built_in_tool run_input mcp_own_output uploaded_files rewritten_by_plugin screened_by_plugin write_kind", {
      remedy: all("kind servers sign_in provider path managed feature cause policy_kind blocker tool check_failure removal_risk long_sleep message details"),
      file_refusal: all("reason matches bytes suggestion"),
      permission_decision: all("decision source reason_type plugin_approval", { auto_mode_rule: all("list name"), hook_framing: all("lead") }),
      mcp_server: all("name source built_in opens_mcp_app"),
      parts: [all("kind length")],
    }),
  ],
  structuredPatch: [all("oldStart oldLines newStart newLines", { lines: true })],
  tool_use_result: all(
    "agentId agentType description resolvedModel modelsUsed toolsUsed totalToolUseCount totalDurationMs totalTokens status isAsync outputFile canReadOutputFile canContinueAgent harnessNoteCount harnessTailCount harnessSectionHash adviceNotes toolsUsedLine worktreePath worktreeBranch taskId sessionUrl",
    { content: true, prompt: true, taskCalls: [all("name", { input: true, result: true })], usage: COUNTS, toolStats: all("readCount searchCount bashCount editFileCount linesAdded linesRemoved otherToolCount frameCount") },
  ),
};
/** A text part of a message. */
export const TEXT_PART: KnownMembers = all("type text", { citations: true, cache_control: true });
/** `of` for every name in `map`: a model's or a subagent's name is no member of Claude Code's. */
const each = (map: JsonValue | undefined, of: KnownMembers): KnownMembers => (isObject(map) ? Object.fromEntries(Object.keys(map).map((name) => [name, of])) : "plain");
/** The lists of one such object. */
export function recordMembers(name: string, value: JsonValue): KnownMembers {
  if (name === "subagent_stats" && isObject(value)) return { ...STATS, by_type: each(value["by_type"], {}) };
  if (name === "usage_report" && isObject(value) && isObject(value["session"])) return { ...REPORT, session: { ...SESSION, model_usage: each(value["session"]["model_usage"], MODEL_USE) } };
  return RECORDS[name] ?? {};
}

const PART = names("type text citations cache_control");
const DEFERRED = names("id name input");

/** The same for what a mapped message passes on whole: the text parts of a user message, `diagnostics`, and a result's
 *  account of its run, Claude Code's notes on a tool result, and its report on a subagent. A deferred call's `input`
 *  and any other tool's result are content, and stay. */
export function readPassedOn(frame: Json, read: (name: string, v: JsonValue) => JsonValue | undefined): Json {
  const over = (o: Json, by: { readonly [member: string]: (v: JsonValue) => JsonValue | undefined }): Json => {
    if (!Object.keys(by).some((k) => Object.hasOwn(o, k))) return o;
    return readUndeclared(o, new Set(Object.keys(o).filter((k) => !Object.hasOwn(by, k))), (k, v) => by[k]?.(v));
  };
  switch (frame["type"]) {
    case "user": {
      const part = (p: JsonValue): JsonValue => (isObject(p) && p["type"] === "text" ? readUndeclared(p, PART, read) : p);
      return over(frame, {
        message: (m) => (isObject(m) ? over(m, { content: (c) => (Array.isArray(c) ? c.map(part) : c) }) : m),
      });
    }
    case "result":
      return over(frame, {
        deferred_tool_use: (v) => (isObject(v) ? readUndeclared(v, DEFERRED, read) : v),
      });
    default:
      return frame;
  }
}
