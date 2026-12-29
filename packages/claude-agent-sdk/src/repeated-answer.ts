/**
 * repeated-answer.ts: Claude Code's result repeats the text of the run's last
 * message. That text is already in the message, so `turn.done` goes without it.
 * From SDK 0.3.352 the result joins all texts of that message, with an empty line where
 * something stood between them. An older one gives the last text alone; that stays, because it is
 * not the whole message.
 * A structured value stays, and so do words that are in no message.
 */
import type { AgEvent } from "@silverprotocol/core";

const words = (text: string): string => text.replace(/\s+/g, " ").trim();
/** Whether a result is these texts, whatever space stands between them. */
function isIn(result: unknown, texts: readonly string[]): boolean {
  if (typeof result !== "string" || texts.length === 0) return false;
  return [texts.join(""), texts.join(" ")].some((all) => words(all) === words(result));
}

/** Takes the repeated text out of the events, which this package made anew. One reader for one run. */
export function createRepeatedAnswer(): (events: AgEvent[]) => AgEvent[] {
  /** The last message of each open turn, with its text so far. */
  const last = new Map<string, { readonly id: string; readonly texts: Map<string, string> }>();
  const turnOf = new Map<string, string>();
  const close = (turnId: string | undefined): void => {
    if (turnId === undefined) return;
    const message = last.get(turnId);
    if (message !== undefined) turnOf.delete(message.id);
    last.delete(turnId);
  };
  const read = (e: AgEvent, name: string): string | undefined => {
    const v: unknown = Reflect.get(e, name);
    return typeof v === "string" ? v : undefined;
  };
  return (events) => {
    for (const e of events) {
      const turnId = read(e, "turnId");
      const id = read(e, "id");
      const message = last.get(turnOf.get(read(e, "messageId") ?? "") ?? "");
      if (e.type === "message.start" && e.role === "assistant" && turnId !== undefined && id !== undefined) {
        close(turnId);
        last.set(turnId, { id, texts: new Map() });
        turnOf.set(id, turnId);
      } else if (e.type === "text.delta" && message !== undefined) {
        const block = id ?? "";
        message.texts.set(block, (message.texts.get(block) ?? "") + (read(e, "delta") ?? ""));
      } else if (e.type === "message.remove" && id !== undefined) {
        close(turnOf.get(id));
      } else if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") {
        const texts = [...(last.get(turnId ?? "")?.texts.values() ?? [])].filter((text) => text !== "");
        const outcome: unknown = Reflect.get(e, "outcome");
        if (e.type === "turn.done" && typeof outcome === "object" && outcome !== null && Reflect.get(outcome, "type") === "success" && isIn(Reflect.get(outcome, "result"), texts)) {
          Reflect.deleteProperty(outcome, "result");
        }
        close(turnId);
      }
    }
    return events;
  };
}
