/**
 * failure-words.ts: whose words a failed frame holds, and what a client reads
 * of them. Claude Code repeats the text of one failure in several members and
 * in several frames, so a frame is read here once, before anything is mapped.
 */
import { failureOf, type JsonValue, publicErrorCode, publicErrorText, publicNative } from "@silverprotocol/core";
import { readPassedOn, readUndeclared, readUndeclaredMembers } from "./declared-members.js";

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

/** What Claude Code writes itself when it does not run a tool: the call names no tool, or its arguments don't fit. */
const NOT_A_CALL = /^\s*<tool_use_error>\s*(?:Error: No such tool available|InputValidationError)/;
/** What Claude Code writes for a subagent whose request failed. */
const SUBAGENT_REQUEST_FAILED = /^\s*Agent terminated early due to an API error/;
/** The same in older versions, in a result that counts as successful. */
const REQUEST_FAILED_TEXT = /^\s*API Error: /;

/** The plain text of a list of parts. */
function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p) => (isObject(p) && typeof p["text"] === "string" ? p["text"] : "")).join("\n") : "";
}

/** What older versions write when `/compact` fails, in a message without any mark. */
const COMPACT_FAILED = /^\s*Error during compaction: /;
/** A slash command that failed: Claude Code answers with its words in an ordinary message, and the run counts as successful. */
function isFailedCommand(frame: Json, words: string): boolean {
  const outcome = frame["local_command_outcome"];
  const source = frame["local_command_source"];
  if (isObject(outcome) && outcome["kind"] === "failed") return true;
  if (typeof source === "string") return source.startsWith("<local-command-stderr>");
  const message = frame["message"];
  return isObject(message) && message["model"] === "<synthetic>" && COMPACT_FAILED.test(words);
}

/**
 * Rewrites the frames of one run. With `carry` the words of a failure stay,
 * without known forms of keys; else core's fixed text stands for what Claude
 * Code or the provider said, and for a failed tool result unless the package
 * can show that the words are the tool's own: a built-in tool's, or the reason
 * a person, a rule or a hook gave for a refusal. A frame that says nothing of a
 * failure comes back as it is.
 */
export function createFailureWords(carry: boolean): (frame: JsonValue) => JsonValue {
  /** The tool each call names, from the calls seen so far. */
  const toolByCall = new Map<string, string>();
  /** What the last slash command that failed said: the result of its run repeats it. */
  let commandSaid: string | undefined;
  // Where nothing was said, nothing is put in its place.
  const request = (text: string): string => (text === "" ? "" : failureOf("request", { text }, carry).message);
  const tool = (text: string): string => (text === "" ? "" : failureOf("tool", { text }, carry).message);
  // One fixed text stands for a whole list.
  const texts = (v: JsonValue): JsonValue => {
    if (!Array.isArray(v)) return v;
    const words = v.filter((x) => typeof x === "string" && x.trim() !== "");
    return carry ? v.map(said) : words.slice(0, 1).map(said);
  };
  const code = (v: JsonValue): JsonValue | undefined => (typeof v === "string" ? publicErrorCode(v) : v);
  const text = (v: JsonValue): JsonValue => (typeof v === "string" ? publicErrorText(v) : v);
  const said = (v: JsonValue): JsonValue => (typeof v === "string" ? request(v) : v);
  /** A member nobody declared, by what its name says. */
  const unread = (name: string, v: JsonValue): JsonValue | undefined => {
    const read = publicNative({ [name]: v }, { carryErrorText: carry });
    return isObject(read) ? read[name] : undefined;
  };
  const builtIn = (callId: JsonValue | undefined): boolean => {
    const name = typeof callId === "string" ? toolByCall.get(callId) : undefined;
    return name !== undefined && !name.startsWith("mcp__");
  };

  const isSubagent = (callId: JsonValue | undefined): boolean => typeof callId === "string" && ["Agent", "Task"].includes(toolByCall.get(callId) ?? "");

  const noteCall = (block: JsonValue | undefined): void => {
    if (isObject(block) && block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") {
      toolByCall.set(block["id"], block["name"]);
    }
  };

  /** The API's account of an error beside a message. It holds the server's text once more, beside what a host needs to
   *  offer a fix. */
  const codes = {
    api_error: code,
    api_error_code: code,
    api_error_params: (v: JsonValue): JsonValue => (isObject(v) ? cleaned(changed(readUndeclared(v, new Set(["server_message", "remedy"]), unread), { server_message: said })) : said(v)),
    local_command_source: text,
  };

  function assistant(frame: Json): Json {
    const message = frame["message"];
    const blocks = isObject(message) && Array.isArray(message["content"]) ? message["content"] : [];
    blocks.forEach(noteCall);
    const error = frame["error"];
    if (error === undefined || error === null) {
      const words = textOf(blocks);
      if (!isFailedCommand(frame, words)) return changed(frame, codes);
      commandSaid = words;
    }
    const content = blocks.map((b) => (isObject(b) && b["type"] === "text" ? changed(b, { text: said }) : b));
    return changed(frame, {
      message: (m) => (isObject(m) ? changed(m, { content: (c) => (Array.isArray(c) ? content : c), stop_details: cleaned }) : m),
      error: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v),
      ...codes,
    });
  }

  function result(frame: Json): Json {
    const answered = frame["subtype"] === "success";
    // Why the model stopped is no failure's text, and stays.
    if (answered && frame["is_error"] !== true) {
      const repeated = commandSaid !== undefined && frame["result"] === commandSaid;
      commandSaid = undefined;
      return changed(frame, { stop_reason: text, ...(repeated ? { result: said } : {}) });
    }
    return changed(frame, { stop_reason: text, result: said, errors: texts, api_error_code: code, startup_failure_reason: code });
  }

  function toolResults(frame: Json): Json {
    const message = frame["message"];
    const content = isObject(message) ? message["content"] : undefined;
    if (!isObject(message) || !Array.isArray(content)) return frame;
    const failed = content.filter((b): b is Json => isObject(b) && b["type"] === "tool_result" && b["is_error"] === true);
    if (failed.length === 0) return subagentAnswer(frame, message, content);
    const notes = Array.isArray(frame["tool_result_meta"]) ? frame["tool_result_meta"].filter(isObject) : [];
    /** Whether a result's words are the tool's own, or a reason for a refusal. */
    const own = (b: Json): boolean => {
      const words = textOf(b["content"]);
      if (notes.some((n) => n["id"] === b["tool_use_id"] && typeof n["non_execution_kind"] === "string")) return true;
      return builtIn(b["tool_use_id"]) && !NOT_A_CALL.test(words) && !SUBAGENT_REQUEST_FAILED.test(words);
    };
    const kept = new Set(failed.filter(own));
    const block = (b: JsonValue): JsonValue => {
      if (!isObject(b) || !failed.includes(b)) return b;
      if (carry || kept.has(b)) return changed(b, { content: cleaned, structuredContent: cleaned });
      return changed(b, { content: (v) => tool(textOf(v)), structuredContent: () => undefined });
    };
    const keptIds = new Set([...kept].map((b) => b["tool_use_id"]));
    const copied = (v: JsonValue): JsonValue => (typeof v === "string" ? tool(v) : v);
    /** Claude Code's note on a result: its advice can repeat the result's words. */
    const note = (n: JsonValue): JsonValue => {
      if (!isObject(n) || carry || keptIds.has(n["id"] ?? null)) return cleaned(n);
      return cleaned(changed(n, { remedy: (v) => (isObject(v) ? changed(v, { message: copied, details: copied }) : v) }));
    };
    // The sibling repeats the content of the frame's one result. The tool's own `_meta` is no result (SPEC §2.1) and stays.
    const sibling = (v: JsonValue): JsonValue | undefined => {
      if (carry || kept.size === failed.length) return cleaned(v);
      return isObject(v) ? cleaned(changed(readUndeclared(v, new Set(["_meta"]), unread), { content: () => undefined, structuredContent: () => undefined })) : undefined;
    };
    return changed(frame, {
      message: () => ({ ...message, content: content.map(block) }),
      tool_use_result: sibling,
      tool_result_meta: (v) => (Array.isArray(v) ? v.map(note) : v),
    });
  }

  /** A subagent that never reached the model, reported as its answer: that text is replaced, the result stays as it is. */
  function subagentAnswer(frame: Json, message: Json, content: readonly JsonValue[]): Json {
    const report = frame["tool_use_result"];
    if (!isObject(report) || report["totalTokens"] !== 0) return frame;
    const answer = (v: JsonValue): JsonValue =>
      Array.isArray(v) ? v.map((p) => (isObject(p) && typeof p["text"] === "string" && REQUEST_FAILED_TEXT.test(p["text"]) ? changed(p, { text: said }) : p)) : v;
    const results = content.map((b) => (isObject(b) && b["type"] === "tool_result" && isSubagent(b["tool_use_id"]) ? changed(b, { content: answer }) : b));
    return changed(frame, { message: () => ({ ...message, content: results }), tool_use_result: () => changed(readUndeclared(report, new Set(["content", "prompt", "description"]), unread), { content: answer }) });
  }

  function system(frame: Json): Json {
    // A failed task repeats the words of the call that started it. Those of a command are the command's own.
    const taskSaid = builtIn(frame["tool_use_id"]) && !isSubagent(frame["tool_use_id"]) ? text : said;
    switch (frame["subtype"]) {
      case "task_notification":
        return changed(frame, {
          ...(frame["status"] === "failed" ? { summary: taskSaid } : {}),
          failure: (v) => (isObject(v) ? changed(readUndeclared(v, new Set(["message", "details"]), unread), { message: taskSaid, details: taskSaid }) : taskSaid(v)),
        });
      case "local_command_output":
        return changed(frame, { content: (v) => (typeof v === "string" && v.startsWith("<local-command-stderr>") ? said(v) : v) });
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
      case "files_persisted":
        return changed(frame, { failed: (v) => (Array.isArray(v) ? v.map((f) => (isObject(f) ? changed(f, { error: said }) : f)) : v) });
      default:
        return frame;
    }
  }

  return (native) => {
    if (!isObject(native)) return native;
    const frame = readPassedOn(readUndeclaredMembers(native, unread), unread);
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
        if (isObject(event)) noteCall(event["content_block"]);
        return frame;
      }
      default:
        return frame;
    }
  };
}
