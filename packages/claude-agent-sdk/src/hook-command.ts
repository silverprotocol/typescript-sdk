/**
 * hook-command.ts: when a command hook refuses something, Claude Code quotes the hook's shell command, with its path on
 * the server, before the reason that the hook gave. The command is the app's own and goes no further; the reason does.
 *
 * Where Claude Code marks what a hook refused, the mark decides. Without a mark, its own fixed words before the command
 * do. The same sentence in words that are not known here, as of a version that nobody ran, is held back whole. Where a
 * tool's own error could stand, that takes more than a word: the error of a linter speaks of hooks and has brackets too.
 */
import type { JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Claude Code's own words before a quoted command or, for a hook that is a function or gives JSON, before its reason: one form for each kind of hook that can refuse. */
const BEFORE =
  /^\s*(?:Error: |skipped: |<local-command-stderr>)?(?:\w+(?::\S+)? hook error: |\w+ hook feedback:\n|\w+ operation blocked by hook:\n|Compaction blocked by \w+ hook: )/;
/** The same in other words: its first line speaks of a hook, and then something is quoted. */
const LIKE = /^[^\n]{0,200}\bhooks?\b[^[]{0,80}\[/i;
/** And what is quoted has a path in it or ends as a command does. A shell command's own error begins with its exit code. */
const LIKE_COMMAND = /^[^\n]{0,200}\bhooks?\b[^[]{0,80}\[(?:[^\]\n]*\/|[\s\S]*\]: )/i;
/** Something is quoted as a command is. */
const QUOTED = /\[[\s\S]*\]: /;
const END = "]: ";
const REMOVED = "[removed]";
/** What a person had written stands behind the reason, and can hold anything. */
const PROMPT = "\n\nOriginal prompt: ";

/** A command can hold the sign that ends it, so the last one counts: more goes, never less. */
function withoutCommand(text: string, unknown: RegExp | undefined): string {
  const before = BEFORE.exec(text)?.[0];
  if (before === undefined) return unknown?.test(text) === true ? REMOVED : text;
  if (text[before.length] !== "[") return text; // the reason alone
  const prompt = text.indexOf(PROMPT);
  const inReason = prompt < 0 ? -1 : text.lastIndexOf(END, prompt - END.length);
  const end = inReason >= before.length ? inReason : text.lastIndexOf(END);
  return before + REMOVED + (end < before.length ? "" : text.slice(end + 1));
}

/** `o` with one member read anew, if it is there. */
const over = (o: Json, name: string, by: (v: JsonValue) => JsonValue): Json => (Object.hasOwn(o, name) ? { ...o, [name]: by(o[name] ?? null) } : o);
/** A text, or the texts of a list of blocks. `unknown` says which text in other words is held back. */
const texts =
  (unknown: RegExp | undefined) =>
  (v: JsonValue): JsonValue =>
    typeof v === "string" ? withoutCommand(v, unknown) : Array.isArray(v) ? v.map((b) => (isObject(b) && b["type"] === "text" ? over(b, "text", texts(unknown)) : b)) : v;
/** Claude Code wrote all of it. */
const own = texts(LIKE);

/** Whether a hook refused what a prompt's frame speaks of; undefined if no mark says it, as in older versions. */
function isPromptRefused(frame: Json): boolean | undefined {
  for (const name of ["prompt_submit_outcome", "prompt_ending"]) {
    const mark = frame[name];
    if (isObject(mark) && mark["kind"] !== undefined) return mark["kind"] === "blocked_by_hook";
  }
  return undefined;
}

/** How the result of one call is read; undefined: as it is. */
function readerOf(frame: Json, toolCallId: JsonValue | undefined): ((v: JsonValue) => JsonValue) | undefined {
  const notes = frame["tool_result_meta"];
  const note = Array.isArray(notes) ? notes.find((n) => isObject(n) && n["id"] === toolCallId) : undefined;
  if (!isObject(note)) return texts(LIKE_COMMAND);
  if (note["refused_by"] !== undefined) return note["refused_by"] === "hook" ? (v) => texts(QUOTED)(texts(LIKE)(v)) : undefined;
  if (note["mcp_error_source"] !== undefined) return undefined; // the tool's own error
  const decision = note["permission_decision"];
  // The call was let through. A hook on a task can still refuse, in the known words.
  return isObject(decision) && decision["decision"] === "accept" ? texts(undefined) : texts(LIKE_COMMAND);
}

function toolResult(frame: Json): Json {
  const message = frame["message"];
  const blocks = isObject(message) ? message["content"] : undefined;
  if (!isObject(message) || !Array.isArray(blocks)) return frame;
  const report = frame["tool_use_result"];
  // A refused task says it in its report alone.
  const isReportOfNo = isObject(report) && report["success"] === false;
  let read: ((v: JsonValue) => JsonValue) | undefined;
  const content = blocks.map((b) => {
    const by = isObject(b) && b["type"] === "tool_result" && (isReportOfNo || b["is_error"] === true) ? readerOf(frame, b["tool_use_id"]) : undefined;
    read ??= by;
    return by !== undefined && isObject(b) ? over(b, "content", by) : b;
  });
  if (read === undefined) return frame;
  const by = read;
  return over({ ...frame, message: { ...message, content } }, "tool_use_result", (v) => (isObject(v) ? over(over(v, "error", by), "content", by) : by(v)));
}

/** The frame without the command of a hook that refused. Only what Claude Code wrote itself is read, never a model's answer. */
export function withoutHookCommand(frame: JsonValue): JsonValue {
  if (!isObject(frame)) return frame;
  switch (frame["type"] === "system" ? frame["subtype"] : frame["type"]) {
    case "user":
      return toolResult(frame);
    case "informational":
      return isPromptRefused(frame) === false ? frame : over(frame, "content", own);
    case "status":
      return over(frame, "compact_error", own);
    case "assistant": {
      const message = frame["message"];
      if (!isObject(message) || message["model"] !== "<synthetic>") return frame;
      return over({ ...frame, message: over(message, "content", own) }, "local_command_source", own);
    }
    case "result":
      // Without a turn of the model there is no answer of it.
      return frame["num_turns"] === 0 && isPromptRefused(frame) !== false ? over(frame, "result", own) : frame;
    default:
      return frame;
  }
}
