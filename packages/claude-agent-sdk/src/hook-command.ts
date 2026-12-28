/**
 * hook-command.ts: when a command hook refuses something, Claude Code quotes the hook's shell command, with its path on
 * the server, before the reason that the hook gave. The command is the app's own and goes no further; the reason does.
 *
 * Where Claude Code marks what a hook refused, the mark decides. Without a mark, its own fixed words before the command
 * do. A text that speaks of a hook and quotes something in words that are not known here is held back whole: it can be
 * the same sentence of a version that nobody ran.
 */
import type { JsonValue } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Claude Code's own words before a quoted command, one form for each kind of hook that can refuse. */
const BEFORE =
  /^(?:Error: |skipped: |<local-command-stderr>)?(?:\w+(?::\S+)? hook error: |\w+ hook feedback:\n|\w+ operation blocked by hook:\n|Compaction blocked by \w+ hook: )(?=\[)/;
/** The same in other words: its first line speaks of a hook, and then something is quoted. A command's own failed output
 *  has its exit code on that line. */
const LIKE = /^[^\n]{0,200}\bhooks?\b[^[]{0,80}\[/i;
const END = "]: ";
const REMOVED = "[removed]";
/** What a person had written stands behind the reason, and can hold anything. */
const PROMPT = "\n\nOriginal prompt: ";

/** A command can hold the sign that ends it, so the last one counts: more goes, never less. */
function withoutCommand(text: string): string {
  const before = BEFORE.exec(text)?.[0];
  if (before === undefined) return LIKE.test(text) ? REMOVED : text;
  const prompt = text.indexOf(PROMPT);
  const inReason = prompt < 0 ? -1 : text.lastIndexOf(END, prompt - END.length);
  const end = inReason >= before.length ? inReason : text.lastIndexOf(END);
  return before + REMOVED + (end < before.length ? "" : text.slice(end + 1));
}

/** `o` with one member read anew, if it is there. */
const over = (o: Json, name: string, by: (v: JsonValue) => JsonValue): Json => (Object.hasOwn(o, name) ? { ...o, [name]: by(o[name] ?? null) } : o);
/** A text, or the texts of a list of blocks. */
const texts = (v: JsonValue): JsonValue =>
  typeof v === "string" ? withoutCommand(v) : Array.isArray(v) ? v.map((b) => (isObject(b) && b["type"] === "text" ? over(b, "text", texts) : b)) : v;

/** What Claude Code's marks say of a refusal by a hook; undefined if it gives none, as older versions do. */
function markOf(frame: Json, toolCallId?: JsonValue): boolean | undefined {
  const notes = frame["tool_result_meta"];
  const note = Array.isArray(notes) ? notes.find((n) => isObject(n) && n["id"] === toolCallId) : undefined;
  if (toolCallId !== undefined) return isObject(note) && note["refused_by"] !== undefined ? note["refused_by"] === "hook" : undefined;
  for (const name of ["prompt_submit_outcome", "prompt_ending"]) {
    const mark = frame[name];
    if (isObject(mark) && mark["kind"] !== undefined) return mark["kind"] === "blocked_by_hook";
  }
  return undefined;
}

function toolResult(frame: Json): Json {
  const message = frame["message"];
  const blocks = isObject(message) ? message["content"] : undefined;
  if (!isObject(message) || !Array.isArray(blocks)) return frame;
  const report = frame["tool_use_result"];
  // A refused task says it in its report alone.
  const isReportOfNo = isObject(report) && report["success"] === false;
  const isRefused = (b: JsonValue): b is Json =>
    isObject(b) && b["type"] === "tool_result" && (isReportOfNo || b["is_error"] === true) && markOf(frame, b["tool_use_id"] ?? null) !== false;
  if (!blocks.some(isRefused)) return frame;
  const read = { ...frame, message: { ...message, content: blocks.map((b) => (isRefused(b) ? over(b, "content", texts) : b)) } };
  return over(read, "tool_use_result", (v) => (isObject(v) ? over(over(v, "error", texts), "content", texts) : texts(v)));
}

/** The frame without the command of a hook that refused. Only what Claude Code wrote itself is read, never a model's answer. */
export function withoutHookCommand(frame: JsonValue): JsonValue {
  if (!isObject(frame)) return frame;
  switch (frame["type"] === "system" ? frame["subtype"] : frame["type"]) {
    case "user":
      return toolResult(frame);
    case "informational":
      return markOf(frame) === false ? frame : over(frame, "content", texts);
    case "status":
      return over(frame, "compact_error", texts);
    case "assistant": {
      const message = frame["message"];
      if (!isObject(message) || message["model"] !== "<synthetic>") return frame;
      return over({ ...frame, message: over(message, "content", texts) }, "local_command_source", texts);
    }
    case "result":
      // Without a turn of the model there is no answer of it.
      return frame["num_turns"] === 0 && markOf(frame) !== false ? over(frame, "result", texts) : frame;
    default:
      return frame;
  }
}
