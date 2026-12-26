/** Compares what a user sees with what a user should see, in words a reader understands. */
import type { TimelineItem, View } from "./client.js";

export interface Difference {
  /** Which run of the conversation: 1, or 2 after an approval. */
  run: number;
  what: string;
  expected: unknown;
  actual: unknown;
}

/** Neighbouring text blocks as one: they hold the same words, in several pieces. */
function joined(timeline: readonly TimelineItem[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  for (const item of timeline) {
    const last = out.at(-1);
    if (item.kind !== "tool" && last !== undefined && last.kind === item.kind) out[out.length - 1] = { kind: item.kind, text: (last as { text: string }).text + item.text };
    else out.push(item);
  }
  return out;
}

/** A run did what the script says: what a scenario expects of one view. */
export interface Expected extends Omit<View, "models" | "tokens" | "timeline" | "speakers"> {
  /** Set when a second agent answers: its text, once, under its name. The rest of the conversation is then not compared,
   *  because each framework has its own way back to the first agent. */
  helper?: { name: string; text: string };
  /** `result: null`: the framework writes this text, so it is not compared. */
  timeline: Array<Exclude<TimelineItem, { kind: "tool" }> | (Omit<Extract<TimelineItem, { kind: "tool" }>, "result" | "pictures"> & { result: string | null; pictures?: number })>;
  /** null: the model never reported them. */
  tokens: View["tokens"] | null;
  /** "any" when no model answered; each engine asks for a model of its own, so only its presence is compared. */
  models: "one" | "any";
}

/** A file's place on the machine that ran the test differs each time and is nobody's business. */
const withoutPaths = (text: string): string => text.replace(/\/[^\s\]"]*\/tool-results\/[^\s\]"]*/g, "/a/folder/on/the/server/picture.png");

export function compare(expected: readonly Expected[], views: readonly View[]): Difference[] {
  const found: Difference[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (views.length !== expected.length) found.push({ run: 0, what: "runs", expected: expected.length, actual: views.length });
  for (const [i, want] of expected.entries()) {
    const got = views[i];
    if (got === undefined) continue;
    const add = (what: string, e: unknown, a: unknown) => { if (!same(e, a)) found.push({ run: i + 1, what, expected: e, actual: a }); };

    add("how the run ended", want.ended, got.ended);
    add("told finished too early", want.finishedTooEarly, got.finishedTooEarly);
    add("client needs a snapshot", want.needsResync, got.needsResync);
    if (want.helper !== undefined) {
      const { name, text } = want.helper;
      const said = got.speakers.filter((s) => s.text.replace(/\n/g, "").includes(text));
      add("how often the second agent's answer appears", 1, said.length);
      if (said.length > 0) add("who the second agent's answer is from", name, said[0]?.name);
      continue;
    }

    const names = want.timeline.flatMap((t) => (t.kind === "tool" ? [t.name] : []));
    const texts = (t: readonly { kind: string; text?: string }[], kind = "text") => t.flatMap((x) => (x.kind === kind ? [x.text] : []));
    const cards = <T extends { kind: string }>(t: readonly T[]) => t.flatMap((x) => (x.kind === "tool" ? [x as Extract<T, { kind: "tool" }>] : []));
    // A provider's own web search may have a card; it belongs to an answer with sources.
    const isSearch = (name: string) => want.sources.length > 0 && name === "web_search_call";
    // A tool the script never called has a card of the framework's own; the others are compared one by one.
    const isExpected = (name: string) => names.some((n) => n === name || name.endsWith(`__${n}`));
    const extra = cards(got.timeline).filter((c) => !isExpected(c.name) && !isSearch(c.name)).map((c) => c.name);
    add("extra tool cards", [], extra);
    const shown = got.timeline.filter((t) => t.kind !== "tool" || isExpected(t.name));
    add("one text in one block", true, joined(shown).length === shown.length);
    add("texts", texts(want.timeline), texts(joined(shown)));
    add("thinking", texts(want.timeline, "thinking"), texts(joined(shown), "thinking"));
    add("order", want.timeline.map((t) => t.kind), joined(shown).map((t) => t.kind));
    for (const [j, card] of cards(want.timeline).entries()) {
      const c = cards(shown)[j];
      if (c === undefined) continue;
      add("tool name", card.name, c.name);
      add("tool input", card.input, c.input);
      add("tool status", card.status, c.status);
      if (card.result !== null) add("tool result", card.result, withoutPaths(c.result));
      add("pictures on the tool card", card.pictures ?? 0, c.pictures);
    }
    add("finish reason", want.finishReason, got.finishReason);
    // The card's name is compared above; here only whether the request points to the right card.
    add("waiting for the user", want.waitingFor, got.waitingFor.map((w) => ({ ...w, card: names.find((n) => w.card === n || w.card?.endsWith(`__${n}`) === true) ?? w.card })));
    add("sources", want.sources, got.sources);
    // The server's words are enough: a framework may write around them.
    add("error message", want.error, want.error !== undefined && got.error?.includes(want.error) === true ? want.error : got.error);
    if (want.tokens !== null) add("tokens", want.tokens, got.tokens);
    if (want.models === "one") add("model named", want.models, got.models.length === 1 ? "one" : got.models.length === 0 ? "none" : "several");
  }
  return found;
}
