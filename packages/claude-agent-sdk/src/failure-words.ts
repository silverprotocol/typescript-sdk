/**
 * failure-words.ts: whose words a failed frame holds, and what a client reads
 * of them. Claude Code repeats the text of one failure in several members and
 * in several frames, so a frame is read here once, before anything is mapped.
 */
import { failureOf, type JsonValue, publicData, publicErrorCode, publicErrorText, publicFile, publicNames, publicNative, publicValues, type ReadLimit, REQUEST_FAILED } from "@silverprotocol/core";
import { isKnownKind, readPassedOn, readUndeclared, readUndeclaredMembers } from "./declared-members.js";
import { createModelNames } from "./model-names.js";
import { forgetOldest } from "./newest.js";
import { isUnmarkedRefusal } from "./hook-command.js";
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
function cleanedBy(v: JsonValue, data: (v: string) => JsonValue, name?: string): JsonValue {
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

/** Ids go out as they came, wherever they stand: a client joins events by them. */
const AS_IT_CAME: ReadonlySet<string> = new Set([
  ...["id", "uuid", "session_id", "parent_tool_use_id", "tool_use_id", "task_id", "run_id", "parent_task_id", "agent_id", "request_id", "hook_id", "command_uuid", "file_id", "api_message_id"],
  ...["user_message_uuid", "user_message_uuids", "supersedes", "retracted_message_uuids", "refused_user_message_uuid", "report_message_uuids", "preceding_tool_use_ids", "new_conversation_id", "transcript_session_ids"],
  ...["agentId", "taskId", "sessionId", "runId", "senderTaskId", "fromSession", "uploaded_files"],
]);
const PATHS: ReadonlySet<string> = new Set(["cwd", "original_cwd", "auto", "team", "path", "additional_directories", "filename", "output_file", "outputFile", "worktreePath", "projectKey", "subpath"]);
/**
 * A path without known forms of keys. What only a name before it marks, as in `token=…`, stays: a host opens a file by its
 * path. The signs between a name and its value are put aside for the reading.
 */
const cleanPath = (path: string): string => {
  const plain = path.replaceAll("=", "\u0001").replaceAll(/:(?!\/\/)/g, "\u0002");
  const read = publicErrorText(plain);
  return read === plain ? path : read.replaceAll("\u0001", "=").replaceAll("\u0002", ":");
};
const asItCame = (name: string, v: JsonValue): boolean => AS_IT_CAME.has(name) && (Array.isArray(v) ? v.every((x) => typeof x !== "object") : typeof v !== "object");
const pathOr = (name: string, v: JsonValue): JsonValue | undefined => {
  if (!PATHS.has(name)) return undefined;
  if (typeof v === "string") return cleanPath(v);
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v.map((x) => (typeof x === "string" ? cleanPath(x) : x)) : undefined;
};
/** An object of Claude Code's own, without known forms of keys. Its ids and paths are known by their names. Not for what a tool wrote. */
function cleanedRecord(v: JsonValue, text: (v: string) => JsonValue = publicErrorText): JsonValue {
  if (typeof v === "string") return text(v);
  if (Array.isArray(v)) return v.map((x) => cleanedRecord(x, text));
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asItCame(k, x) ? x : pathOr(k, x) ?? cleanedRecord(x, text)]));
}
/** What of a subagent's report is the conversation's. */
const OF_THE_TASK: ReadonlySet<string> = new Set(["content", "prompt", "description", "taskCalls"]);
const isReport = (v: JsonValue): v is Json => isObject(v) && typeof v["agentId"] === "string";
/** The report on a subagent whose call failed. */
const reportOfFailed = (v: Json): Json => {
  const read = withoutSecretMembers(v, OF_THE_TASK);
  return isObject(read) ? read : v;
};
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

/** What Claude Code writes itself when it does not run a tool: the call names no tool, or its arguments don't fit. */
const NOT_A_CALL = /^\s*<tool_use_error>\s*(?:Error: No such tool available|InputValidationError)/;
/** What Claude Code writes before the work of a subagent whose request failed, in a result that counts as successful. */
const NOTE_OF_A_FAILURE = /(^|\n)[^\S\n]*Agent terminated early due to an API error[\s\S]*?(?=Everything below is PARTIAL output|$)/;
/** The same as the whole answer in older versions, where the subagent used no tokens. */
const REQUEST_FAILED_TEXT = /^\s*(?:Failed to authenticate\. )?API Error: /;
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

/** The plain text of a list of parts. */
function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p) => (isObject(p) && typeof p["text"] === "string" ? p["text"] : "")).join("\n") : "";
}

/** Whether `copy` is `text` as Claude Code repeats it: the same, or with "Error: " before it. */
const isRepeatOf = (copy: string, text: string): boolean => text !== "" && (copy === text || (copy.length === text.length + 7 && copy.startsWith("Error: ") && copy.endsWith(text)));

/** A message, an event and a tool's result are read member by member, and Claude Code's notes on a result by their own reader. */
const APART = ["message", "event", "tool_use_result", "tool_result_meta"];
/** What a model, a tool or the app wrote. */
const CONTENT = ["prompt", "description", "task_description", "suggestion", "memories", "resource_links", "result", "structured_output", "deferred_tool_use", "permission_denials"];
/** Cleaned by the reader of their kind, as the words of a failure. */
const READ = ["summary", "failure", "output", "stdout", "stderr", "decision_reason", "content", "api_refusal_explanation", "text", "compact_error", "error", "errors", "stop_reason", "api_error", "api_error_code", "api_error_params", "local_command_source", "startup_failure_reason"];
const NOT_HERE: ReadonlySet<string> = new Set([...APART, ...CONTENT]);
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
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [named(k), asItCame(k, x) ? x : pathOr(k, x) ?? clean(x)]));
  };
  /** The words of a failure are texts, and those are clean. */
  const cleanedBut = (o: Json, skipped: ReadonlySet<string>): Json =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, skipped.has(k) || LISTS.has(k) || asItCame(k, v) || (IS_READ.has(k) && typeof v !== "object") ? v : pathOr(k, v) ?? clean(v)]));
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
      return changed(read, {
        message: (m) => (isObject(m) ? cleanedBut(m, new Set(["content"])) : m),
        tool_result_meta: (v) => cleanedRecord(v, text),
        tool_use_result: (v) => (isReport(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => (OF_THE_TASK.has(k) ? [k, x] : Object.entries(cleanedRecord({ [k]: x }, text) ?? {})[0] ?? [k, x]))) : v),
      });
    case "tool_use_summary":
      return changed(read, { summary: clean });
    default:
      return read;
  }
}

/** Whether Claude Code wrote this message itself: it says so by the model it names. */
const isOwnWords = (frame: Json): boolean => isObject(frame["message"]) && frame["message"]["model"] === "<synthetic>";
/** What older versions write when `/compact` fails, without any mark of a failure. */
const COMPACT_FAILED = /^\s*(?:Error: )*(?:Error during compaction|API Error): /;
/** A slash command that failed: Claude Code answers with its words in an ordinary message, and the run counts as successful. */
function isFailedCommand(frame: Json, words: string): boolean {
  const outcome = frame["local_command_outcome"];
  const source = frame["local_command_source"];
  if ((isObject(outcome) && outcome["kind"] === "failed") || (typeof source === "string" && source.startsWith("<local-command-stderr>"))) return true;
  return isOwnWords(frame) && COMPACT_FAILED.test(words);
}

/**
 * Rewrites the frames of one run. With `carry` the words of a failure stay,
 * without known forms of keys; else core's fixed text stands for what Claude
 * Code or the provider said, and for a failed tool result unless the package
 * can show that the words are the tool's own: a built-in tool's, or the reason
 * a person, a rule or a hook gave for a refusal. A frame that says nothing of a
 * failure comes back as it is. `onReplaced` hears each text that a fixed one stands for.
 */
export function createFailureWords(carry: boolean, limitOf: () => ReadLimit, onReplaced: (text: string) => void = () => {}): (frame: JsonValue) => JsonValue {
  const modelNames = createModelNames();
  /** The `data:` addresses read in the current frame: a result can stand in it twice, and counts once for the limit. */
  let dataLimit: ReadLimit | undefined;
  let dataNow = new Map<string, JsonValue>();
  const knownData = (): Map<string, JsonValue> => {
    const limit = limitOf();
    if (dataLimit !== limit) [dataLimit, dataNow] = [limit, new Map()];
    return dataNow;
  };
  const data = (v: string, limit = ofAnyLength()): JsonValue => {
    const known = knownData().get(v);
    if (known !== undefined) return known;
    const read = publicData(v, { limit });
    dataNow.set(v, read);
    return read;
  };
  const cleaned = (v: JsonValue): JsonValue => cleanedBy(v, data);
  /** The sibling of a tool's result: what the tool gave. Claude Code's report on a subagent is read later (`writtenByOthers`). */
  const cleanedSibling = (v: JsonValue): JsonValue => (isReport(v) ? v : cleaned(v));
  /** What a failed tool gave. */
  const ofFailed = (v: JsonValue): JsonValue => cleaned(withoutSecretMembers(v));
  const siblingOfFailed = (v: JsonValue): JsonValue => (isReport(v) ? reportOfFailed(v) : ofFailed(v));
  /** The tool each call names, from the calls seen so far. */
  const toolByCall = new Map<string, string>();
  /** What was said about the failure of the subagent that each call started. Its result can repeat it. */
  const failuresByCall = new Map<string, Set<string>>();
  const noteFailure = (callId: JsonValue | undefined, ...said: (JsonValue | undefined)[]): void => {
    if (typeof callId !== "string") return;
    const known = failuresByCall.get(callId) ?? new Set<string>();
    // A very short text could stand anywhere.
    for (const s of said) if (typeof s === "string" && s.trim().length >= 8) known.add(s.trim());
    failuresByCall.set(callId, known);
    forgetOldest(failuresByCall);
  };
  /** Whether the last message of this run was the model's; else the words of a failure in it, if it told of one. A result
   *  that counts as successful repeats them. */
  let modelSpoke = false;
  let failureSaid: string | undefined;
  // Where nothing was said, nothing is put in its place.
  const fixed = (what: "request" | "tool", text: string): string => {
    if (text === "") return "";
    if (!carry) onReplaced(text);
    return failureOf(what, { text }, carry).message;
  };
  const request = (text: string): string => fixed("request", text);
  const tool = (text: string): string => fixed("tool", text);
  /** The words of a failed tool. The app's hook can put a value without any in their place: that is no empty failure. */
  const failedResult = (v: JsonValue): string => {
    const text = textOf(v);
    if (!carry && Array.isArray(v)) for (const p of v) if (isObject(p) && typeof p["text"] === "string") onReplaced(p["text"]);
    const isEmpty = v === "" || (Array.isArray(v) && v.every((p) => isObject(p) && p["type"] === "text"));
    return text.trim() !== "" || isEmpty ? tool(text) : failureOf("tool", { text: "failed" }, carry).message;
  };
  // One fixed text stands for a whole list.
  const texts = (v: JsonValue): JsonValue => {
    if (!Array.isArray(v)) return v;
    const words = v.filter((x) => typeof x === "string" && x.trim() !== "");
    if (!carry) for (const x of words) said(x);
    return carry ? v.map(said) : words.slice(0, 1).map(said);
  };
  const code = (v: JsonValue): JsonValue | undefined => (typeof v === "string" ? publicErrorCode(v) : v);
  const text = (v: JsonValue): JsonValue => (typeof v === "string" ? publicErrorText(v) : v);
  const said = (v: JsonValue): JsonValue => (typeof v === "string" ? request(v) : v);
  /** A tool's result in the assistant's own message. */
  const served = (block: JsonValue): JsonValue =>
    readServedResult(block, { instead: carry ? undefined : failedResult, clean: cleaned, code: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v) });
  /** What was read of the current frame because nobody declared it. */
  const done = new Set<JsonValue>();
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
  /** The last short value read under each name: a streamed message repeats the same id on every piece of it. A text in an address
   *  counts for the limit of its own frame, so it is not kept. */
  const lastRead = new Map<string, { readonly value: JsonValue; readonly read: JsonValue | undefined }>();
  /** What was read in the current frame, by its name: a second reading of the same text would count twice for the limit. */
  let readIn: ReadLimit | undefined;
  let readNow = new Map<string, Set<JsonValue>>();
  /** A member nobody declared, by what its name says. */
  const unread = (name: string, v: JsonValue): JsonValue | undefined => {
    const limit = limitOf();
    if (readIn !== limit) [readIn, readNow] = [limit, new Map()];
    const now = readNow.get(name) ?? new Set();
    if (now.has(v)) return v;
    readNow.set(name, now);
    const last = lastRead.get(name);
    if (last !== undefined && last.value === v) return last.read;
    const all = publicNative({ [name]: v }, { carryErrorText: carry, limit });
    const read = isObject(all) ? Object.values(all)[0] : undefined; // core can give it another name
    if (read !== undefined && (typeof read === "object" || String(read).length > 200)) done.add(read);
    if (read !== undefined) now.add(read);
    dataIn(read, (one) => knownData().set(one, publicData(one, { limit: ofAnyLength() })));
    if (typeof v !== "object" && String(v).length <= 200 && !/^\s*data:/i.test(String(v))) {
      lastRead.set(name, { value: v, read });
      forgetOldest(lastRead, 100);
    }
    return read;
  };
  const nameOf = (callId: JsonValue | undefined): string | undefined => (typeof callId === "string" ? toolByCall.get(callId) : undefined);
  const isLocal = (callId: JsonValue | undefined): boolean => LOCAL_TOOLS.has(nameOf(callId) ?? "");

  /** The calls that name a file of Claude Code's own. */
  const ownFileCalls = new Set<string>();
  const readsOwn = (b: Json): boolean => typeof b["tool_use_id"] === "string" && ownFileCalls.has(b["tool_use_id"]);
  const noteCall = (block: JsonValue | undefined): void => {
    if (isObject(block) && block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") {
      toolByCall.set(block["id"], block["name"]);
      if (readsOwnFile(block["input"])) ownFileCalls.add(block["id"]);
    }
  };

  /** The API's account of an error beside a message. It holds the server's text once more, or Claude Code's own, beside what a host needs to
   *  offer a fix. */
  const codes = {
    api_error: code,
    api_error_code: code,
    api_error_params: (v: JsonValue): JsonValue => (isObject(v) ? cleaned(changed(readUndeclared(v, new Set(["server_message", "own_words", "remedy"]), unread), { server_message: said, own_words: said })) : said(v)),
    local_command_source: text,
  };

  /** The report that comes with the answer to `/usage` has the same table. */
  const usageReport = (v: JsonValue): JsonValue => {
    const session = isObject(v) ? v["session"] : undefined;
    return isObject(v) && isObject(session) ? changed(v, { session: () => changed(session, { model_usage: modelNames([session["model_usage"]]) }) }) : v;
  };
  function assistant(given: Json): Json {
    const frame = changed(given, { usage_report: usageReport, message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? c.map(served) : c) }) : m) });
    const message = frame["message"];
    const blocks = isObject(message) && Array.isArray(message["content"]) ? message["content"] : [];
    blocks.forEach(noteCall);
    const words = textOf(blocks);
    const isTop = typeof frame["parent_tool_use_id"] !== "string";
    const error = frame["error"];
    if (error === undefined || error === null) {
      if (!isFailedCommand(frame, words)) {
        if (isTop) [modelSpoke, failureSaid] = [!isOwnWords(frame), undefined];
        if (!isOwnWords(frame)) return changed(frame, codes);
        // Not marked as a failure, though it can tell of one.
        const cleanedText = blocks.map((b) => (isObject(b) && b["type"] === "text" ? changed(b, { text }) : b));
        return changed(frame, { ...codes, message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? cleanedText : c) }) : m) });
      }
    }
    if (isTop) [modelSpoke, failureSaid] = [false, words];
    const params = frame["api_error_params"];
    noteFailure(isTop ? "" : frame["parent_tool_use_id"], ...blocks.map((b) => (isObject(b) ? b["text"] : undefined)), isObject(params) ? params["server_message"] : undefined);
    const content = blocks.map((b) => (isObject(b) && b["type"] === "text" ? changed(b, { text: said }) : b));
    return changed(frame, {
      message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? content : c), stop_details: cleaned }) : m),
      error: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v),
      ...codes,
    });
  }

  function result(given: Json): Json {
    const named = modelNames([given["modelUsage"], given["model_usage_since_last_result"]]);
    const frame = changed(given, { modelUsage: named, model_usage_since_last_result: named });
    const answered = frame["subtype"] === "success";
    // Why the model stopped is no failure's text, and stays.
    const [repeats, failed] = [!modelSpoke, failureSaid !== undefined && failureSaid === frame["result"]];
    [modelSpoke, failureSaid] = [false, undefined];
    if (answered && frame["is_error"] !== true) {
      return changed(frame, { stop_reason: text, ...(repeats ? { result: failed ? said : text } : {}) });
    }
    return changed(frame, { stop_reason: text, result: said, errors: texts, api_error_code: code, startup_failure_reason: code });
  }

  function toolResults(given: Json): Json {
    const said = given["message"];
    // A refusal that is not marked as an error keeps its words, in every case without known forms of keys.
    const isQuiet = isObject(said) && Array.isArray(said["content"]) && said["content"].some((b) => isUnmarkedRefusal(given, b));
    const frame = isQuiet
      ? changed(given, {
          message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? c.map((b) => (isUnmarkedRefusal(given, b) ? ofFailed(b) : b)) : c) }) : m),
          tool_use_result: siblingOfFailed,
        })
      : given;
    const message = frame["message"];
    const content = isObject(message) ? message["content"] : undefined;
    if (!isObject(message)) return frame;
    // No tool's result: Claude Code tells the model something, such as the summary of what was said before. A person's own
    // message comes back only as a replay, which has no event.
    if (!Array.isArray(content) || !content.some((b) => isObject(b) && b["type"] === "tool_result")) {
      return changed(frame, { message: () => changed(message, { content: cleaned }) });
    }
    const failed = content.filter((b): b is Json => isObject(b) && b["type"] === "tool_result" && b["is_error"] === true);
    if (failed.length === 0) return handedOn(frame, message, content);
    const notes = Array.isArray(frame["tool_result_meta"]) ? frame["tool_result_meta"].filter(isObject) : [];
    /** Whether a result's words are the tool's own, or a reason for a refusal. */
    const own = (b: Json): boolean => {
      const words = textOf(b["content"]);
      if (notes.some((n) => n["id"] === b["tool_use_id"] && typeof n["non_execution_kind"] === "string")) return true;
      return isLocal(b["tool_use_id"]) && !NOT_A_CALL.test(words);
    };
    const kept = new Set(failed.filter(own));
    const block = (b: JsonValue): JsonValue => {
      if (!isObject(b) || !failed.includes(b)) return b;
      if (carry || kept.has(b)) return changed(b, { content: ofFailed, structuredContent: ofFailed });
      return changed(b, { content: failedResult, structuredContent: () => undefined });
    };
    const keptIds = new Set([...kept].map((b) => b["tool_use_id"]));
    const copied = (v: JsonValue): JsonValue => (typeof v === "string" ? tool(v) : v);
    /** Claude Code's note on a result: its advice can repeat the result's words. */
    const note = (given: JsonValue): JsonValue => {
      const n = isObject(given) && failed.some((b) => b["tool_use_id"] === given["id"]) ? withoutSecretMembers(given) : given;
      if (!isObject(n) || carry || keptIds.has(n["id"] ?? null)) return cleanedRecord(n);
      return cleanedRecord(changed(n, { remedy: (v) => (isObject(v) ? changed(v, { message: copied, details: copied }) : v) }));
    };
    // The sibling repeats the content of the frame's one result. The tool's own `_meta` is no result (SPEC §2.1) and stays.
    // Claude Code writes a failure's text there once more, word for word. No event has that copy, so it is not read again. The
    // frame of a call that did not run can go out whole, if the stream ends too early: that one keeps it, and it is read.
    const isRepeat = (v: JsonValue): boolean => typeof v === "string" && !notes.some((n) => n["non_execution_kind"] !== undefined) && failed.some((b) => isRepeatOf(v, textOf(b["content"])));
    const sibling = (v: JsonValue): JsonValue | undefined => {
      if (isRepeat(v)) return undefined;
      if (carry || kept.size === failed.length) return siblingOfFailed(v);
      if (isReport(v)) return changed(reportOfFailed(v), { content: () => undefined, structuredContent: () => undefined });
      return isObject(v) ? ofFailed(changed(readUndeclared(v, new Set(["_meta"]), unread), { content: () => undefined, structuredContent: () => undefined })) : undefined;
    };
    return changed(frame, {
      message: () => ({ ...message, content: content.map(block) }),
      tool_use_result: sibling,
      tool_result_meta: (v) => (Array.isArray(v) ? v.map(note) : v),
    });
  }

  /**
   * What a tool that asks others handed on, in a result that counts as successful. For a subagent, Claude Code can put a
   * note before its answer that tells why it stopped: the note's words are a failure's, the work beside it is the
   * subagent's and stays, without known forms of keys.
   */
  function handedOn(frame: Json, message: Json, content: readonly JsonValue[]): Json {
    const report = frame["tool_use_result"];
    const isReport = isObject(report) && (typeof report["agentId"] === "string" || typeof report["totalTokens"] === "number");
    const neverAnswered = isObject(report) && report["totalTokens"] === 0;
    const words = (t: JsonValue, known: ReadonlySet<string>): JsonValue => {
      if (typeof t !== "string") return t;
      if (neverAnswered && REQUEST_FAILED_TEXT.test(t)) return said(t);
      if (carry) return publicErrorText(t);
      // The longest first: one can hold another.
      const told = [...known].sort((a, b) => b.length - a.length).reduce((out, s) => out.replaceAll(s, REQUEST_FAILED), t);
      return publicErrorText(told.replace(NOTE_OF_A_FAILURE, (_, before: string) => `${before}${REQUEST_FAILED}\n\n`));
    };
    const answer = (v: JsonValue, known: ReadonlySet<string>): JsonValue => (Array.isArray(v) ? v.map((p) => (isObject(p) ? cleaned(changed(p, { text: (t) => words(t, known) })) : cleaned(p))) : words(v, known));
    const isAnswer = (b: JsonValue): b is Json => {
      if (!isObject(b) || b["type"] !== "tool_result") return false;
      const name = nameOf(b["tool_use_id"]);
      return readsOwn(b) || (name === undefined ? isReport : asksOthers(name));
    };
    const answers = content.filter(isAnswer);
    if (answers.length === 0) return frame;
    // A file of Claude Code's own can tell of any failure of the run.
    const knownOf = (b: Json): ReadonlySet<string> =>
      readsOwn(b) ? new Set([...failuresByCall.values()].flatMap((said) => [...said])) : (typeof b["tool_use_id"] === "string" ? failuresByCall.get(b["tool_use_id"]) : undefined) ?? new Set();
    const all = new Set(answers.flatMap((b) => [...knownOf(b)]));
    return changed(frame, {
      message: () => ({ ...message, content: content.map((b) => (isAnswer(b) ? changed(b, { content: (v) => answer(v, knownOf(b)), structuredContent: cleaned }) : b)) }),
      tool_use_result: (v) => (isObject(v) ? cleanedSibling(changed(v, { content: (c) => answer(c, all) })) : answer(v, all)),
    });
  }

  function system(frame: Json): Json {
    // A failed task repeats the words of the call that started it. Those of a command are the command's own.
    const taskSaid = isLocal(frame["tool_use_id"]) ? text : said;
    switch (frame["subtype"]) {
      case "task_notification": {
        const failure = frame["failure"];
        if (frame["status"] === "failed") noteFailure(frame["tool_use_id"], frame["summary"], ...(isObject(failure) ? [failure["message"], failure["details"]] : [failure]));
        return changed(frame, {
          summary: frame["status"] === "failed" ? taskSaid : text,
          // As in the result of a tool: only one that worked keeps the addresses as they came.
          resource_links: (v) => (frame["status"] === "completed" ? v : ofFailed(v)),
          failure: (given) => {
            const v = frame["status"] === "completed" ? given : withoutSecretMembers(given);
            return isObject(v) ? changed(readUndeclared(v, new Set(["message", "details"]), unread), { message: taskSaid, details: taskSaid }) : taskSaid(v);
          },
        });
      }
      case "local_command_output":
        return changed(frame, { content: (v) => (typeof v === "string" && v.startsWith("<local-command-stderr>") ? said(v) : cleaned(v)) });
      case "task_progress":
        return changed(frame, { summary: text });
      case "task_updated":
        return changed(frame, { patch: (p) => (isObject(p) ? changed(p, { error: said }) : p) });
      case "hook_progress":
      case "hook_response":
        return changed(frame, { output: text, stdout: text, stderr: text });
      case "permission_denied":
        return changed(frame, { message: text, decision_reason: text });
      // Notices in Claude Code's words, not marked as a failure, though they can tell of one.
      case "informational":
      case "model_refusal_fallback":
      case "model_refusal_no_fallback":
        return changed(frame, { content: text, api_refusal_explanation: text });
      case "notification":
        return changed(frame, { text });
      case "status":
        return changed(frame, { compact_error: said });
      case "mirror_error":
        return changed(frame, { error: said });
      // They go out only if the app asks for them. What a plugin's failure says is a failure's words.
      case "init":
        return changed(frame, { plugin_errors: (v) => (Array.isArray(v) ? v.map((e) => (isObject(e) ? changed(e, { message: said }) : e)) : v) });
      case "files_persisted":
        return changed(frame, { failed: (v) => (Array.isArray(v) ? v.map((f) => (isObject(f) ? changed(f, { error: said }) : f)) : v) });
      default:
        return frame;
    }
  }

  const readKind = (frame: Json): Json => {
    switch (frame["type"]) {
      case "assistant":
        return assistant(frame);
      case "user":
        return toolResults(frame);
      case "result":
        return result(frame);
      case "system":
        return system(frame);
      case "auth_status":
        return changed(frame, { error: said });
      case "stream_event": {
        const event = frame["event"];
        if (!isObject(event) || !isObject(event["content_block"])) return frame;
        noteCall(event["content_block"]);
        return changed(frame, { event: () => changed(event, { content_block: served }) });
      }
      default:
        return frame;
    }
  };

  return (native) => {
    if (!isObject(native)) return native;
    done.clear();
    const frame = readPassedOn(readUndeclaredMembers(native, unread), unread);
    return writtenByOthers(readKind(frame), (v) => done.has(v), beside);
  };
}
