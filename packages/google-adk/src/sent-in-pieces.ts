/**
 * sent-in-pieces.ts: what a streamed reply has sent already, besides its text and its calls. In `StreamingMode.SSE`, ADK passes a
 * chunk of the model on as a `partial: true` event with everything in it, and repeats all of the reply in the event that closes
 * it. Text and calls have rules of their own; this one is for the other parts, and for Google's search box and the queries of its search.
 */
type Part = { readonly text?: unknown; readonly functionCall?: unknown; readonly functionResponse?: unknown };

export class SentInPieces {
  /** The reply of one agent: how often each part went out in a chunk, and the search boxes and queries that did. */
  readonly #open = new Map<string, { parts: Map<string, number>; boxes: Set<string> }>();

  /** Whether a part of a closing event has gone out in a chunk. A reply can hold the same part twice, so each is counted. */
  isRepeat(reply: string, part: Part, isPartial: boolean): boolean {
    if (typeof part.text === "string" || part.functionCall !== undefined || part.functionResponse !== undefined) return false;
    if (!isPartial && !this.#open.has(reply)) return false;
    const { parts } = this.#replyOf(reply);
    const name = JSON.stringify(part);
    const sent = parts.get(name) ?? 0;
    if (isPartial) return void parts.set(name, sent + 1), false;
    if (sent > 0) parts.set(name, sent - 1);
    return sent > 0;
  }

  /** Whether a reply has shown this search box, or these queries. Google gives it with each of a reply's events that has its sources. */
  isShown(reply: string, box: string, isPartial: boolean): boolean {
    if (!isPartial && !this.#open.has(reply)) return false;
    const { boxes } = this.#replyOf(reply);
    if (boxes.has(box)) return true;
    boxes.add(box);
    return false;
  }

  keys(): Iterable<string> {
    return this.#open.keys();
  }
  /** A reply is over: the next one can hold the same again. */
  delete(reply: string): boolean {
    return this.#open.delete(reply);
  }

  #replyOf(reply: string): { parts: Map<string, number>; boxes: Set<string> } {
    const open = this.#open.get(reply) ?? { parts: new Map<string, number>(), boxes: new Set<string>() };
    this.#open.set(reply, open);
    return open;
  }
}
