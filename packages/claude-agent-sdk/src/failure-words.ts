/**
 * failure-words.ts: a failure's own words can repeat what a request held.
 * Claude Code repeats the text of one failure in several members and in several
 * frames, so a frame is read here once, before anything is mapped, and known
 * forms of keys, tokens and passwords are taken out of those words.
 */
import { type JsonValue, publicErrorCode, publicErrorText, publicNative, type ReadLimit } from "@silverprotocol/core";
import { readPassedOn, readUndeclaredMembers } from "./declared-members.js";
import { isUnmarkedRefusal } from "./hook-command.js";
import { namesOwnFile } from "./own-file.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every text in `v`, at any depth, without known forms of keys. Member names stay. */
function cleaned(v: JsonValue): JsonValue {
  if (typeof v === "string") return publicErrorText(v);
  if (Array.isArray(v)) return v.map(cleaned);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleaned(x)]));
}

/** `o` with some members changed, each only if it is there; undefined takes a member out. */
function changed(o: Json, by: { readonly [k: string]: (v: JsonValue) => JsonValue | undefined }): Json {
  return Object.fromEntries(
    Object.entries(o).flatMap(([k, v]): [string, JsonValue][] => {
      const change = Object.hasOwn(by, k) ? by[k] : undefined;
      const next = change === undefined ? v : change(v);
      return next === undefined ? [] : [[k, next]];
    }),
  );
}
/** The named members, cleaned. */
const cleanedIn = (o: Json, ...members: string[]): Json => changed(o, Object.fromEntries(members.map((m) => [m, cleaned])));
const code = (v: JsonValue): JsonValue | undefined => (typeof v === "string" ? publicErrorCode(v) : v);

/** Reads a member nobody declared by what its name says. The last short value of each name is kept: a streamed message
 *  repeats the same id on every piece of it. A text in an address
 *  counts for the limit of its own frame, so it is not kept. */
function undeclaredReader(limitOf: () => ReadLimit): (name: string, v: JsonValue) => JsonValue | undefined {
  const lastRead = new Map<string, { readonly value: JsonValue; readonly read: JsonValue | undefined }>();
  return (name, v) => {
    const last = lastRead.get(name);
    if (last !== undefined && last.value === v) return last.read;
    const all = publicNative({ [name]: v }, { limit: limitOf() });
    const read = isObject(all) ? all[name] : undefined;
    if (typeof v !== "object" && String(v).length <= 200 && !/^\s*data:/i.test(String(v))) lastRead.set(name, { value: v, read });
    return read;
  };
}

/**
 * Whether Claude Code wrote this message itself: it says so by the model it names. It answers so when a request or a
 * slash command failed, in words that differ from version to version and often without any mark of a failure. So all it
 * writes itself is cleaned, whatever it says.
 */
function isOwnWords(frame: Json): boolean {
  const outcome = frame["local_command_outcome"];
  const source = frame["local_command_source"];
  const message = frame["message"];
  if (typeof frame["error"] === "string" || (isObject(outcome) && outcome["kind"] === "failed")) return true;
  return (typeof source === "string" && source.startsWith("<local-command-stderr>")) || (isObject(message) && message["model"] === "<synthetic>");
}

/** The API's account of an error beside a message. */
const codes = { api_error: code, api_error_code: code, api_error_params: cleaned, local_command_source: cleaned };

function assistant(frame: Json): Json {
  const error = frame["error"];
  if ((error === undefined || error === null) && !isOwnWords(frame)) return changed(frame, codes);
  const texts = (c: JsonValue): JsonValue => (Array.isArray(c) ? c.map((b) => (isObject(b) && b["type"] === "text" ? cleanedIn(b, "text") : b)) : c);
  return changed(frame, {
    message: (m) => (isObject(m) ? changed(m, { content: texts }) : m),
    error: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v),
    ...codes,
  });
}

/**
 * The built-in tools that work on the server itself: what one of them says is its own. Any other can ask a provider or
 * another server, a search on the web or a subagent for example, and can hand on that one's reason, also in a result
 * that counts as successful. A tool that a later version adds is one of those until it is listed here.
 */
const LOCAL_TOOLS: ReadonlySet<string> = new Set([
  ...["Bash", "BashOutput", "PowerShell", "KillShell", "KillBash", "Monitor", "TaskStop"],
  ...["Read", "Write", "Edit", "MultiEdit", "NotebookRead", "NotebookEdit", "Glob", "Grep", "LS", "LSP"],
  ...["TodoRead", "TodoWrite", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "ReportFindings"],
  ...["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree"],
]);
/** Whether a call names a file that Claude Code writes about its own work, in any of its arguments. */
const readsOwnFile = (input: JsonValue | undefined): boolean => input !== undefined && namesOwnFile(JSON.stringify(input));
/** Whether a built-in tool asks others. A tool of an app or an MCP server is not built in: its result is content. */
const asksOthers = (name: string): boolean => !LOCAL_TOOLS.has(name) && !name.startsWith("mcp__");

function toolResults(frame: Json, toolByCall: ReadonlyMap<string, string>, ownFileCalls: ReadonlySet<string>): Json {
  const message = frame["message"];
  const content = isObject(message) ? message["content"] : undefined;
  if (!isObject(message)) return frame;
  const isResult = (b: JsonValue): b is Json => isObject(b) && b["type"] === "tool_result";
  const results = Array.isArray(content) ? content.filter(isResult) : [];
  // No tool's result: Claude Code tells the model something, such as the summary of what was said before. A person's own
  // message comes back only as a replay, which has no event.
  if (results.length === 0) return changed(frame, { message: (m) => (isObject(m) ? cleanedIn(m, "content") : m) });
  const report = frame["tool_use_result"];
  // A subagent's answer can hold the reason why it stopped, also beside work it did, in a result that counts as successful.
  const isReport = isObject(report) && (typeof report["agentId"] === "string" || typeof report["totalTokens"] === "number");
  const isCleaned = (b: Json): boolean => {
    const callId = typeof b["tool_use_id"] === "string" ? b["tool_use_id"] : "";
    const name = toolByCall.get(callId);
    return b["is_error"] === true || isUnmarkedRefusal(frame, b) || ownFileCalls.has(callId) || (name === undefined ? isReport : asksOthers(name));
  };
  if (!results.some(isCleaned)) return frame;
  return changed(frame, {
    message: () => ({ ...message, content: Array.isArray(content) ? content.map((b) => (isResult(b) && isCleaned(b) ? cleanedIn(b, "content", "structuredContent") : b)) : null }),
    // It repeats the one result of the frame.
    tool_use_result: cleaned,
    tool_result_meta: cleaned,
  });
}

function system(frame: Json): Json {
  switch (frame["subtype"]) {
    // Older versions report a subagent whose request failed as a task that ended well.
    case "task_progress":
    case "task_notification":
      return cleanedIn(frame, "summary", "failure");
    case "local_command_output":
      return changed(frame, { content: (v) => (typeof v === "string" && v.startsWith("<local-command-stderr>") ? cleaned(v) : v) });
    case "task_updated":
      return changed(frame, { patch: (p) => (isObject(p) ? cleanedIn(p, "error") : p) });
    case "hook_progress":
    case "hook_response":
      return cleanedIn(frame, "output", "stdout", "stderr");
    case "permission_denied":
      return cleanedIn(frame, "message", "decision_reason");
    // Notices in Claude Code's words, not marked as a failure, though they can tell of one.
    case "informational":
    case "model_refusal_fallback":
    case "model_refusal_no_fallback":
      return cleanedIn(frame, "content", "api_refusal_explanation");
    case "notification":
      return cleanedIn(frame, "text");
    case "status":
      return cleanedIn(frame, "compact_error");
    case "mirror_error":
      return cleanedIn(frame, "error");
    case "files_persisted":
      return changed(frame, { failed: (v) => (Array.isArray(v) ? v.map((f) => (isObject(f) ? cleanedIn(f, "error") : f)) : v) });
    default:
      return frame;
  }
}

/**
 * Cleans the words of a failure in the frames of one run. A frame that says
 * nothing of a failure comes back as it is.
 */
export function createFailureCleaner(limitOf: () => ReadLimit): (frame: JsonValue) => JsonValue {
  const unread = undeclaredReader(limitOf);
  /** Whether the last message of this run was the model's. If not, the result repeats words of Claude Code, also where it
   *  counts as successful. */
  let modelSpoke = false;
  /** The tool each call names. */
  const toolByCall = new Map<string, string>();
  /** The calls that name a file of Claude Code's own. */
  const ownFileCalls = new Set<string>();
  const noteCalls = (blocks: JsonValue | undefined): void => {
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (isObject(b) && b["type"] === "tool_use" && typeof b["id"] === "string" && typeof b["name"] === "string") {
        toolByCall.set(b["id"], b["name"]);
        if (readsOwnFile(b["input"])) ownFileCalls.add(b["id"]);
      }
    }
  };

  function result(frame: Json): Json {
    const repeated = !modelSpoke;
    modelSpoke = false;
    // Why the model stopped is no failure's text, and stays.
    if (frame["subtype"] === "success" && frame["is_error"] !== true) return repeated ? cleanedIn(frame, "stop_reason", "result") : cleanedIn(frame, "stop_reason");
    return changed(frame, { stop_reason: cleaned, result: cleaned, errors: cleaned, api_error_code: code, startup_failure_reason: code });
  }

  /** An object that goes out beside a message, without known forms of keys at any depth. A text in an address counts for the
   *  limit of its frame. */
  const report = (v: JsonValue): JsonValue => {
    if (typeof v === "string") return /^\s*data:/i.test(v) ? publicNative(v, { limit: limitOf() }) : publicErrorText(v);
    if (Array.isArray(v)) return v.map(report);
    return isObject(v) ? Object.fromEntries(Object.entries(v).map(([name, x]) => [name, report(x)])) : v;
  };
  /** The details of a refusal, and Claude Code's answers to `/usage` and `/context` as data. */
  function withoutKeysBeside(frame: Json): Json {
    const details = (m: JsonValue): JsonValue => (isObject(m) ? changed(m, { stop_details: report }) : m);
    if (frame["type"] === "assistant") return changed(frame, { message: details, usage_report: report, context_usage: report });
    if (frame["type"] === "stream_event") return changed(frame, { event: (e) => (isObject(e) ? changed(e, { delta: details, message: details }) : e) });
    return frame;
  }
  const readKind = (frame: Json): Json => {
    switch (frame["type"]) {
      case "assistant": {
        const message = frame["message"];
        noteCalls(isObject(message) ? message["content"] : undefined);
        if (typeof frame["parent_tool_use_id"] !== "string") modelSpoke = !isOwnWords(frame);
        return assistant(frame);
      }
      case "stream_event": {
        const event = frame["event"];
        noteCalls(isObject(event) ? [event["content_block"] ?? null] : undefined);
        return frame;
      }
      case "user":
        return toolResults(frame, toolByCall, ownFileCalls);
      case "result":
        return result(frame);
      case "system":
        return system(frame);
      case "auth_status":
        return cleanedIn(frame, "error");
      default:
        return frame;
    }
  };

  return (native) => {
    if (!isObject(native)) return native;
    const frame = readPassedOn(readUndeclaredMembers(native, unread), unread);
    return withoutKeysBeside(readKind(frame));
  };
}
