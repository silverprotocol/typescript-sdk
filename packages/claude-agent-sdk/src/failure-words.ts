/**
 * failure-words.ts: a failure's own words can repeat what a request held.
 * Claude Code repeats the text of one failure in several members and in several
 * frames, so a frame is read here once, before anything is mapped, and known
 * forms of keys, tokens and passwords are taken out of those words.
 */
import { type JsonValue, publicData, publicErrorCode, publicErrorText, publicFile, publicNames, publicNative, publicValues, type ReadLimit } from "@silverprotocol/core";
import { isKnownKind, readPassedOn, readUndeclaredMembers } from "./declared-members.js";
import { isUnmarkedRefusal } from "./hook-command.js";
import { createModelNames } from "./model-names.js";
import { namesOwnFile } from "./own-file.js";
import { readServedResult } from "./served-results.js";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const DATA = /^\s*data:/i;
/** A text is read whatever its length: nothing of a tool's result is cut. */
const ofAnyLength = (): ReadLimit => ({ left: Number.MAX_SAFE_INTEGER });
/** Every `data:` address in `v`, at any depth. */
function dataIn(v: JsonValue | undefined, hear: (v: string) => void): void {
  if (typeof v === "string") DATA.test(v) && hear(v);
  else if (Array.isArray(v)) for (const x of v) dataIn(x, hear);
  else if (isObject(v)) for (const x of Object.values(v)) dataIn(x, hear);
}
/** Every text in `v`, at any depth, without known forms of keys, and so every name of a member. `data` reads a `data:` address. */
function cleanedBy(v: JsonValue, data: DataReader, name?: string): JsonValue {
  if (typeof v === "string") {
    if (DATA.test(v)) return data(v);
    return publicFile(v, name !== undefined && /^(?:data|blob|bytes)$/.test(name)) ?? publicErrorText(v);
  }
  if (Array.isArray(v)) return v.map((x) => cleanedBy(x, data));
  if (!isObject(v)) return v;
  const named = publicNames(v, { failure: true });
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [named(k), cleanedBy(x, data, k)]));
}
/**
 * What a failed tool gave, without each value whose member says by its name that it is a secret: see `publicValues`. Everything
 * else stays, and is read after this. Not for a result that worked. `v` itself where nothing changes.
 */
function withoutSecretMembers(v: JsonValue, keep?: ReadonlySet<string>): JsonValue {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) {
    const out = v.map((x) => withoutSecretMembers(x));
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  const valueOf = publicValues(v);
  const out = Object.entries(v).map(([k, x]): [string, JsonValue] => [k, keep?.has(k) === true ? x : withoutSecretMembers(valueOf(k, x))]);
  return out.some(([k, x]) => x !== v[k]) ? Object.fromEntries(out) : v;
}
/** How a `data:` address in the current frame is read. */
type DataReader = (v: string) => JsonValue;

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
/** Ids join events with each other, so none may change. A message, an event and a tool's result are read member by member. */
const JOINS = ["uuid", "session_id", "parent_tool_use_id", "message", "event", "tool_use_result", "tool_result_meta"];
/** What a model, a tool or the app wrote. */
const CONTENT = ["prompt", "description", "task_description", "suggestion", "memories", "resource_links", "result", "structured_output", "deferred_tool_use", "permission_denials"];
/** Cleaned by the reader of their kind, as the words of a failure. */
const READ = ["summary", "failure", "output", "stdout", "stderr", "decision_reason", "content", "api_refusal_explanation", "text", "compact_error", "error", "errors", "stop_reason", "api_error", "api_error_code", "api_error_params", "local_command_source", "startup_failure_reason"];
const NOT_HERE: ReadonlySet<string> = new Set([...JOINS, ...CONTENT]);
/** The text of a sign-in holds its address and code, which the person needs as they are. */
const OF_A_SIGN_IN: ReadonlySet<string> = new Set([...NOT_HERE, "output"]);
const IS_READ: ReadonlySet<string> = new Set(READ);
/** Below these, some members are content. */
const LISTS: ReadonlySet<string> = new Set(["patch", "tasks", "failed"]);

const TASK: ReadonlySet<string> = new Set(["description"]);
/** What a piece of a stream holds beside the model's words. */
const PIECE: ReadonlySet<string> = new Set(["type", "text", "thinking", "signature", "partial_json", "citation", "content", "encrypted_content"]);
const STREAMED: ReadonlySet<string> = new Set(["message_start", "message_delta", "message_stop", "content_block_start", "content_block_delta", "content_block_stop"]);
const EVENT: ReadonlySet<string> = new Set(["type", "delta", "content_block", "message"]);

/**
 * Everything else that Claude Code or the provider writes beside the content: reports, reasons, names and settings. None is
 * known to hold a key, and known forms are removed all the same. What the kind's own reader has cleaned is not read again, and
 * neither is what `isDone` knows: the members that nobody declared.
 */
function writtenByOthers(frame: Json, isDone: (v: JsonValue) => boolean, text: (v: string) => JsonValue): Json {
  const clean = (v: JsonValue): JsonValue => {
    if (isDone(v)) return v;
    if (Array.isArray(v)) return v.map(clean);
    if (typeof v === "string") return text(v);
    if (!isObject(v)) return v;
    const named = publicNames(v, { failure: true });
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [named(k), clean(x)]));
  };
  /** The words of a failure are texts, and those are clean. */
  const cleanedBut = (o: Json, skipped: ReadonlySet<string>): Json =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, skipped.has(k) || LISTS.has(k) || (IS_READ.has(k) && typeof v !== "object") ? v : clean(v)]));
  const each = (v: JsonValue, by: (o: Json) => Json): JsonValue => (Array.isArray(v) ? v.map((x) => (isObject(x) ? by(x) : clean(x))) : isObject(v) ? by(v) : clean(v));
  /** The API's message beside its content. */
  const beside = (m: JsonValue): JsonValue => (isObject(m) ? changed(m, { model: clean, stop_details: clean }) : m);
  const words = (o: Json): Json => cleanedBut(o, TASK);
  // Of a kind that nobody knows, core reads everything later, up to its limit. Here only its name.
  if (!isKnownKind(frame)) return changed(frame, { type: clean, subtype: clean });
  const read = changed(cleanedBut(frame, frame["type"] === "auth_status" ? OF_A_SIGN_IN : NOT_HERE), {
    patch: (v) => each(v, words),
    tasks: (v) => each(v, words),
    failed: (v) => each(v, words),
    memories: (v) => each(v, (o) => cleanedBut(o, new Set(["content"]))),
  });
  switch (frame["type"]) {
    case "assistant":
      return changed(read, { message: beside });
    case "stream_event":
      return changed(read, { event: (e) => (isObject(e) && STREAMED.has(String(e["type"])) ? changed(cleanedBut(e, EVENT), { delta: (d) => (isObject(d) ? cleanedBut(d, PIECE) : d), message: beside }) : e) });
    case "user":
      return changed(read, { message: (m) => (isObject(m) ? cleanedBut(m, new Set(["content"])) : m) });
    case "tool_use_summary":
      return changed(read, { summary: clean });
    default:
      return read;
  }
}

/** The named members, cleaned. */
const cleanedIn = (o: Json, data: DataReader, ...members: string[]): Json => changed(o, Object.fromEntries(members.map((m) => [m, (v: JsonValue) => cleanedBy(v, data)])));
const code = (v: JsonValue): JsonValue | undefined => (typeof v === "string" ? publicErrorCode(v) : v);

/** Reads a member nobody declared by what its name says. The last short value of each name is kept: a streamed message
 *  repeats the same id on every piece of it. A text in an address
 *  counts for the limit of its own frame, so it is not kept. */
function undeclaredReader(limitOf: () => ReadLimit, done: Set<JsonValue>): (name: string, v: JsonValue) => JsonValue | undefined {
  const lastRead = new Map<string, { readonly value: JsonValue; readonly read: JsonValue | undefined }>();
  return (name, v) => {
    const last = lastRead.get(name);
    if (last !== undefined && last.value === v) return last.read;
    const all = publicNative({ [name]: v }, { limit: limitOf() });
    const read = isObject(all) ? Object.values(all)[0] : undefined; // core can give it another name
    if (read !== undefined && (typeof read === "object" || String(read).length > 200)) done.add(read);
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

/** A tool's result in the assistant's own message. */
const served = (block: JsonValue, data: DataReader): JsonValue => readServedResult(block, { clean: (v) => cleanedBy(v, data), code: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v) });

/** The API's account of an error beside a message. */
const codes = (data: DataReader) => ({ api_error: code, api_error_code: code, api_error_params: (v: JsonValue) => cleanedBy(v, data), local_command_source: (v: JsonValue) => cleanedBy(v, data) });

function assistant(given: Json, data: DataReader): Json {
  const frame = changed(given, { message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? c.map((b) => served(b, data)) : c) }) : m) });
  const error = frame["error"];
  if ((error === undefined || error === null) && !isOwnWords(frame)) return changed(frame, codes(data));
  const texts = (c: JsonValue): JsonValue => (Array.isArray(c) ? c.map((b) => (isObject(b) && b["type"] === "text" ? cleanedIn(b, data, "text") : b)) : c);
  return changed(frame, {
    message: (m) => (isObject(m) ? changed(m, { content: texts }) : m),
    error: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v),
    ...codes(data),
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

/** What of a subagent's report is the conversation's. */
const OF_THE_TASK: ReadonlySet<string> = new Set(["prompt", "description", "taskCalls"]);

function toolResults(frame: Json, toolByCall: ReadonlyMap<string, string>, ownFileCalls: ReadonlySet<string>, data: DataReader): Json {
  const message = frame["message"];
  const content = isObject(message) ? message["content"] : undefined;
  if (!isObject(message)) return frame;
  const isResult = (b: JsonValue): b is Json => isObject(b) && b["type"] === "tool_result";
  const results = Array.isArray(content) ? content.filter(isResult) : [];
  // No tool's result: Claude Code tells the model something, such as the summary of what was said before. A person's own
  // message comes back only as a replay, which has no event.
  if (results.length === 0) return changed(frame, { message: (m) => (isObject(m) ? cleanedIn(m, data, "content") : m) });
  const report = frame["tool_use_result"];
  // A subagent's answer can hold the reason why it stopped, also beside work it did, in a result that counts as successful.
  const isReport = isObject(report) && (typeof report["agentId"] === "string" || typeof report["totalTokens"] === "number");
  const isCleaned = (b: Json): boolean => {
    const callId = typeof b["tool_use_id"] === "string" ? b["tool_use_id"] : "";
    const name = toolByCall.get(callId);
    return b["is_error"] === true || isUnmarkedRefusal(frame, b) || ownFileCalls.has(callId) || (name === undefined ? isReport : asksOthers(name));
  };
  if (!results.some(isCleaned)) return frame;
  const read = (v: JsonValue): JsonValue => cleanedBy(v, data);
  const isFailed = (b: Json): boolean => b["is_error"] === true || isUnmarkedRefusal(frame, b);
  const readFailed = (v: JsonValue): JsonValue => read(withoutSecretMembers(v));
  const hasFailed = results.some(isFailed);
  const failedCalls = new Set(results.filter(isFailed).map((b) => b["tool_use_id"]));
  return changed(frame, {
    message: () => ({ ...message, content: Array.isArray(content) ? content.map((b) => (isResult(b) && isCleaned(b) ? changed(b, isFailed(b) ? { content: readFailed, structuredContent: readFailed } : { content: read, structuredContent: read }) : b)) : null }),
    // It repeats the one result of the frame.
    tool_use_result: (v) => read(!hasFailed ? v : isReport ? withoutSecretMembers(v, OF_THE_TASK) : withoutSecretMembers(v)),
    tool_result_meta: (v) => read(Array.isArray(v) ? v.map((n) => (isObject(n) && failedCalls.has(n["id"]) ? withoutSecretMembers(n) : n)) : v),
  });
}

function system(frame: Json, data: DataReader): Json {
  switch (frame["subtype"]) {
    // Older versions report a subagent whose request failed as a task that ended well.
    case "task_progress":
      return cleanedIn(frame, data, "summary", "failure");
    case "task_notification":
      // The files that the task gave by reference: as in the result of a tool, only one that worked keeps the addresses as they came.
      return frame["status"] === "completed"
        ? cleanedIn(frame, data, "summary", "failure")
        : cleanedIn(changed(frame, { failure: withoutSecretMembers, resource_links: withoutSecretMembers }), data, "summary", "failure", "resource_links");
    case "local_command_output":
      return changed(frame, { content: (v) => cleanedBy(v, data) });
    case "task_updated":
      return changed(frame, { patch: (p) => (isObject(p) ? cleanedIn(p, data, "error") : p) });
    case "hook_progress":
    case "hook_response":
      return cleanedIn(frame, data, "output", "stdout", "stderr");
    case "permission_denied":
      return cleanedIn(frame, data, "message", "decision_reason");
    // Notices in Claude Code's words, not marked as a failure, though they can tell of one.
    case "informational":
    case "model_refusal_fallback":
    case "model_refusal_no_fallback":
      return cleanedIn(frame, data, "content", "api_refusal_explanation");
    case "notification":
      return cleanedIn(frame, data, "text");
    case "status":
      return cleanedIn(frame, data, "compact_error");
    case "mirror_error":
      return cleanedIn(frame, data, "error");
    case "files_persisted":
      return changed(frame, { failed: (v) => (Array.isArray(v) ? v.map((f) => (isObject(f) ? cleanedIn(f, data, "error") : f)) : v) });
    default:
      return frame;
  }
}

/**
 * Cleans the words of a failure in the frames of one run. A frame that says
 * nothing of a failure comes back as it is.
 */
export function createFailureCleaner(limitOf: () => ReadLimit): (frame: JsonValue) => JsonValue {
  const modelNames = createModelNames();
  /** The report that comes with the answer to `/usage` has the same table. */
  const usageReport = (v: JsonValue): JsonValue => {
    const session = isObject(v) ? v["session"] : undefined;
    return isObject(v) && isObject(session) ? changed(v, { session: () => changed(session, { model_usage: modelNames([session["model_usage"]]) }) }) : v;
  };
  /** What was read of the current frame because nobody declared it. */
  const done = new Set<JsonValue>();
  /** The `data:` addresses read in the current frame: a result can stand in it twice, and counts once for the limit. */
  const dataNow = new Map<string, JsonValue>();
  const data = (v: string, limit = ofAnyLength()): JsonValue => {
    const known = dataNow.get(v);
    if (known !== undefined) return known;
    const read = publicData(v, { limit });
    dataNow.set(v, read);
    return read;
  };
  const cleaned = (v: JsonValue): JsonValue => cleanedBy(v, data);
  /** The short texts read last: a stream repeats the same few on every piece. */
  const short = new Map<string, JsonValue>();
  /** A text beside the content. One in an address counts for the limit of its frame. */
  const beside = (v: string): JsonValue => {
    const last = short.get(v);
    if (last !== undefined) return last;
    if (DATA.test(v)) return data(v, limitOf());
    const read = publicErrorText(v);
    if (v.length <= 200) short.size >= 500 ? short.clear() : short.set(v, read);
    return read;
  };
  const undeclared = undeclaredReader(limitOf, done);
  const unread = (name: string, v: JsonValue): JsonValue | undefined => {
    const read = undeclared(name, v);
    dataIn(read, (one) => dataNow.set(one, publicData(one, { limit: ofAnyLength() })));
    return read;
  };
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

  function result(given: Json): Json {
    const named = modelNames([given["modelUsage"], given["model_usage_since_last_result"]]);
    const frame = changed(given, { modelUsage: named, model_usage_since_last_result: named });
    const repeated = !modelSpoke;
    modelSpoke = false;
    // Why the model stopped is no failure's text, and stays.
    if (frame["subtype"] === "success" && frame["is_error"] !== true) return repeated ? cleanedIn(frame, data, "stop_reason", "result") : cleanedIn(frame, data, "stop_reason");
    return changed(frame, { stop_reason: cleaned, result: cleaned, errors: cleaned, api_error_code: code, startup_failure_reason: code });
  }

  const readKind = (frame: Json): Json => {
    switch (frame["type"]) {
      case "assistant": {
        const message = frame["message"];
        noteCalls(isObject(message) ? message["content"] : undefined);
        if (typeof frame["parent_tool_use_id"] !== "string") modelSpoke = !isOwnWords(frame);
        return assistant(changed(frame, { usage_report: usageReport }), data);
      }
      case "stream_event": {
        const event = frame["event"];
        if (!isObject(event) || !isObject(event["content_block"])) return frame;
        noteCalls([event["content_block"]]);
        return changed(frame, { event: () => changed(event, { content_block: (b) => served(b, data) }) });
      }
      case "user":
        return toolResults(frame, toolByCall, ownFileCalls, data);
      case "result":
        return result(frame);
      case "system":
        return system(frame, data);
      case "auth_status":
        return cleanedIn(frame, data, "error");
      default:
        return frame;
    }
  };

  return (native) => {
    if (!isObject(native)) return native;
    done.clear();
    dataNow.clear();
    const frame = readPassedOn(readUndeclaredMembers(native, unread), unread);
    return writtenByOthers(readKind(frame), (v) => done.has(v), beside);
  };
}
