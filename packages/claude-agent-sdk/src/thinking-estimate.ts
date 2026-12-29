/**
 * thinking-estimate.ts: Claude Code estimates the tokens of its thinking with
 * nearly every piece of it. A client needs far fewer: the first at once, then
 * one for every so many tokens, and the last when the thinking ends. Each
 * estimate is the total so far, so the ones between are in the next. What goes
 * out depends on the frames alone, never on a clock: a recording gives the same
 * events each time.
 */
import type { JsonValue } from "@silverprotocol/core";

/** How far the total moves before the next estimate goes out. No recorded run thinks more than this in a second. */
const EVERY_TOKENS = 250;
type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a frame means for an estimate that waits. */
function read(frame: JsonValue): { estimate?: Json; endsThinking: boolean } {
  if (!isObject(frame)) return { endsThinking: false };
  if (frame["type"] === "system" && frame["subtype"] === "thinking_tokens") return { estimate: frame, endsThinking: false };
  if (frame["type"] === "result") return { endsThinking: true };
  if (typeof frame["parent_tool_use_id"] === "string") return { endsThinking: false }; // a subagent's
  if (frame["type"] === "assistant") return { endsThinking: true };
  const event = frame["type"] === "stream_event" ? frame["event"] : undefined;
  return { endsThinking: isObject(event) && event["type"] !== "content_block_delta" };
}

/** Which estimates go out, each as Claude Code sent it. The state belongs to one normalizer, and goes back with it. */
export function createEstimates(): { take(frame: JsonValue): { before?: Json | undefined; isHeld: boolean }; rest(): Json | undefined } {
  /** The total that went out last in this stretch of thinking. */
  let sent: number | undefined;
  let waiting: Json | undefined;
  const rest = (): Json | undefined => {
    const last = waiting;
    waiting = undefined;
    return last;
  };
  return {
    /** `before`: one that waited and goes out before this frame. `isHeld`: this frame is an estimate that doesn't go out now. */
    take(frame) {
      const { estimate, endsThinking } = read(frame);
      if (estimate !== undefined) {
        const total = estimate["estimated_tokens"];
        const isDue = sent === undefined || typeof total !== "number" || total < sent || total - sent >= EVERY_TOKENS;
        if (!isDue) {
          waiting = structuredClone(estimate); // the app can change its object while this waits
          return { isHeld: true };
        }
        // A total that starts again belongs to another stretch, so the one before it still has its last to send.
        const before = typeof total === "number" && sent !== undefined && total < sent ? rest() : undefined;
        waiting = undefined;
        sent = typeof total === "number" ? total : undefined;
        return { before, isHeld: false };
      }
      if (!endsThinking) return { isHeld: false };
      sent = undefined;
      return { before: rest(), isHeld: false };
    },
    rest,
  };
}
