/**
 * failure-words.ts: a failure's own words can repeat what a request held.
 * Claude Code repeats the text of one failure in several members and in several
 * frames, so a frame is read here once, before anything is mapped, and known
 * forms of keys, tokens and passwords are taken out of those words.
 */
import { type JsonValue, publicErrorCode, publicErrorText } from "@silverprotocol/core";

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

/** What older versions report as the answer of a subagent whose request failed, in a result that counts as successful. */
const REQUEST_FAILED_TEXT = /^\s*API Error: /;

function assistant(frame: Json): Json {
  const error = frame["error"];
  if (error === undefined || error === null) return frame;
  const texts = (c: JsonValue): JsonValue => (Array.isArray(c) ? c.map((b) => (isObject(b) && b["type"] === "text" ? cleanedIn(b, "text") : b)) : c);
  return changed(frame, {
    message: (m) => (isObject(m) ? changed(m, { content: texts }) : m),
    error: (v) => (typeof v === "string" ? (publicErrorCode(v) ?? "unknown") : v),
    api_error: code,
    api_error_code: code,
    api_error_params: cleaned,
  });
}

function toolResults(frame: Json): Json {
  const message = frame["message"];
  const content = isObject(message) ? message["content"] : undefined;
  if (!isObject(message) || !Array.isArray(content)) return frame;
  const isResult = (b: JsonValue): b is Json => isObject(b) && b["type"] === "tool_result";
  if (content.some((b) => isResult(b) && b["is_error"] === true)) {
    return changed(frame, {
      message: () => ({ ...message, content: content.map((b) => (isResult(b) && b["is_error"] === true ? cleanedIn(b, "content", "structuredContent") : b)) }),
      // It repeats the one result of the frame.
      tool_use_result: cleaned,
      tool_result_meta: cleaned,
    });
  }
  const report = frame["tool_use_result"];
  if (!isObject(report) || report["totalTokens"] !== 0) return frame;
  const answer = (v: JsonValue): JsonValue =>
    Array.isArray(v) ? v.map((p) => (isObject(p) && typeof p["text"] === "string" && REQUEST_FAILED_TEXT.test(p["text"]) ? cleanedIn(p, "text") : p)) : v;
  return changed(frame, {
    message: () => ({ ...message, content: content.map((b) => (isResult(b) ? changed(b, { content: answer }) : b)) }),
    tool_use_result: () => changed(report, { content: answer }),
  });
}

function system(frame: Json): Json {
  switch (frame["subtype"]) {
    case "task_notification":
      return frame["status"] === "failed" ? cleanedIn(frame, "summary") : frame;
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

/** `frame` with the words of a failure cleaned. A frame that says nothing of a failure comes back as it is. */
export function cleanFailureWords(frame: JsonValue): JsonValue {
  if (!isObject(frame)) return frame;
  switch (frame["type"]) {
    case "assistant":
      return assistant(frame);
    case "user":
      return toolResults(frame);
    case "result":
      // Why the model stopped is no failure's text, and stays.
      if (frame["subtype"] === "success" && frame["is_error"] !== true) return cleanedIn(frame, "stop_reason");
      return changed(frame, { stop_reason: cleaned, result: cleaned, errors: cleaned, api_error_code: code, startup_failure_reason: code });
    case "system":
      return system(frame);
    case "auth_status":
      return cleanedIn(frame, "error");
    default:
      return frame;
  }
}
