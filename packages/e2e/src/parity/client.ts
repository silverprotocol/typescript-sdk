/**
 * A small client that knows AgJSON and nothing else. It folds the events of a
 * conversation with core's Reducer and says what a user would see. It must not
 * know which framework produced the events: it imports only core, and
 * parity.test.ts checks that no framework is named here.
 */
import { Reducer, type AgBlock, type AgEvent } from "@silverprotocol/core";

export type TimelineItem =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  /** A file in the answer itself; `size`: how much of its data the client has. */
  | { kind: "file"; type: string; mediaType: string | undefined; size: number }
  | { kind: "tool"; name: string; input: unknown; status: string; result: string; pictures: number };

/** What the screen shows when a run has ended. */
export interface View {
  /** The conversation in order. A tool's result is on its card, wherever the result was stored. */
  timeline: TimelineItem[];
  /** How the last run ended: "finished", "waiting", "failed", "cancelled", "cut off" when the stream only broke off, or "open" when nothing closed it. */
  ended: string;
  /** The neutral finish reason of the last turn. */
  finishReason: string | undefined;
  /** How often the client was told "finished" while the run went on. It takes a run to hold one user message. */
  finishedTooEarly: number;
  /** What the client can tell the user about a failure. */
  error: string | undefined;
  /** Open requests to the user, each with the card it belongs to (null when it names no card on screen). */
  waitingFor: Array<{ kind: string; card: string | null }>;
  /** What each open request says: its own message, else what stands on its card. */
  asked: string[];
  /** Links the answer gives as its sources. */
  sources: string[];
  /** How many citations stand on the answer's texts: links, and places in documents too. */
  citations: number;
  /** Tokens of the whole conversation. */
  tokens: { input: number; output: number };
  /** Who said what: the agent's name on each message with text, null when it has none. */
  speakers: Array<{ name: string | null; text: string }>;
  /** The model named on the assistant's messages. */
  models: string[];
  /** The client lost its place and needs a snapshot. */
  needsResync: boolean;
}

const ENDED: Record<string, string> = { success: "finished", paused: "waiting", error: "failed", aborted: "cancelled" };
const textOf = (blocks: readonly AgBlock[]): string => blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

export class Client {
  readonly #reducer = new Reducer();
  #nested = new Set<string>();
  #finishedTooEarly = 0;

  /** One run's events, in order. */
  receive(run: readonly AgEvent[]): View {
    let finished = 0;
    for (const e of run) {
      if (e.type === "subagent.start") this.#nested.add(String(e.turnId));
      if (e.type === "turn.done" && !this.#nested.has(String(e.turnId)) && (e as { outcome?: { type?: string } }).outcome?.type === "success") finished++;
      this.#reducer.push(e);
    }
    const last = [...run].reverse().find((e) => e.type.startsWith("turn.") && !this.#nested.has(String((e as { turnId?: string }).turnId)));
    const endedFinished = last?.type === "turn.done" && (last as { outcome?: { type?: string } }).outcome?.type === "success";
    this.#finishedTooEarly += finished - (endedFinished ? 1 : 0);
    return this.#view();
  }

  #view(): View {
    const { messages, turns } = this.#reducer.result();
    const blocks = messages.flatMap((m) => m.content);
    const results = new Map(blocks.flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, b] as const] : [])));
    const cards = new Map(blocks.flatMap((b) => (b.type === "tool-call" ? [[b.toolCallId, b.name] as const] : [])));
    const timeline = messages.filter((m) => m.role === "assistant" || m.role === "tool").flatMap((m) => m.content).flatMap((b): TimelineItem[] => {
      if (b.type === "text") return [{ kind: "text", text: b.text }];
      if (b.type === "reasoning") return [{ kind: "thinking", text: b.text ?? "" }];
      if (b.type === "image" || b.type === "audio" || b.type === "file") return [{ kind: "file", type: b.type, mediaType: b.source.mediaType, size: b.source.type === "base64" ? b.source.data.length : 0 }];
      if (b.type !== "tool-call") return [];
      const r = results.get(b.toolCallId);
      const status = r === undefined ? "no result" : (r.outcome ?? (r.isError === true ? "error" : "ok"));
      return [{ kind: "tool", name: b.name, input: r?.executedInput ?? b.input, status, result: r === undefined ? "" : r.errorText ?? textOf(r.content), pictures: r?.content.filter((x) => x.type === "image").length ?? 0 }];
    });
    const top = turns.filter((t) => t.parentTurnId === undefined);
    const last = top.at(-1);
    const asks = top.flatMap((t) => (t.outcome?.type === "paused" ? t.outcome.asks : []));
    const known = new Map(top.flatMap((t) => (t.sources ?? []).flatMap((s) => ("url" in s.source ? [[s.sourceId, s.source.url] as const] : []))));
    const cited = blocks.flatMap((b) => (b.type === "text" ? (b.citations ?? []) : [])).flatMap((c) => (c.kind === "url" ? [c.url] : c.kind === "offset" ? c.sourceIds.flatMap((id) => known.get(id) ?? []) : c.source !== undefined ? [c.source] : []));
    return {
      timeline,
      ended: last?.outcome === undefined ? "open" : last.outcome.type === "aborted" && last.outcome.reason === "stream-truncated" ? "cut off" : (ENDED[last.outcome.type] ?? last.outcome.type),
      finishReason: last?.finishReason,
      finishedTooEarly: this.#finishedTooEarly,
      error: last?.outcome?.type === "error" ? last.outcome.message : undefined,
      waitingFor: asks
        .filter((a) => a.toolCallId === undefined || !results.has(a.toolCallId))
        .map((a) => ({ kind: a.kind, card: (a.toolCallId !== undefined ? cards.get(a.toolCallId) : undefined) ?? null })),
      asked: asks
        .filter((a) => a.toolCallId === undefined || !results.has(a.toolCallId))
        .map((a) => a.message ?? JSON.stringify(blocks.find((b) => b.type === "tool-call" && b.toolCallId === a.toolCallId && a.toolCallId !== undefined) ?? "")),
      sources: [...new Set([...cited, ...known.values()])],
      citations: blocks.reduce((n, b) => n + (b.type === "text" ? (b.citations ?? []).length : 0), 0),
      tokens: {
        input: top.reduce((n, t) => n + (t.usage?.inputTokens ?? 0), 0),
        output: top.reduce((n, t) => n + (t.usage?.outputTokens ?? 0), 0),
      },
      speakers: messages.flatMap((m) => (m.role === "assistant" && textOf(m.content) !== "" ? [{ name: m.agentName ?? null, text: textOf(m.content) }] : [])),
      models: [...new Set(messages.flatMap((m) => (m.model !== undefined ? [m.model] : [])))],
      needsResync: this.#reducer.needsResync,
    };
  }
}
