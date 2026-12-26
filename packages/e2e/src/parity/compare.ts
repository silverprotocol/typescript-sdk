/** Compares what a user sees with what a user should see, in words a reader understands. */
import type { TimelineItem, View } from "./client.js";
import type { Scenario } from "./scenarios.js";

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
    if (item.kind === "text" && last?.kind === "text") out[out.length - 1] = { kind: "text", text: last.text + item.text };
    else out.push(item);
  }
  return out;
}

export function compare(expected: Scenario["expected"], views: readonly View[]): Difference[] {
  const found: Difference[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (views.length !== expected.length) found.push({ run: 0, what: "runs", expected: expected.length, actual: views.length });
  for (const [i, want] of expected.entries()) {
    const got = views[i];
    if (got === undefined) continue;
    const add = (what: string, e: unknown, a: unknown) => { if (!same(e, a)) found.push({ run: i + 1, what, expected: e, actual: a }); };

    const names = want.timeline.flatMap((t) => (t.kind === "tool" ? [t.name] : []));
    const texts = (t: readonly TimelineItem[]) => t.flatMap((x) => (x.kind === "text" ? [x.text] : []));
    const cards = (t: readonly TimelineItem[]) => t.flatMap((x) => (x.kind === "tool" ? [x] : []));
    // A tool the script never called has a card of the framework's own; the others are compared one by one.
    const isExpected = (name: string) => names.some((n) => n === name || name.endsWith(`__${n}`));
    const extra = cards(got.timeline).filter((c) => !isExpected(c.name)).map((c) => c.name);
    add("extra tool cards", [], extra);
    const shown = got.timeline.filter((t) => t.kind !== "tool" || isExpected(t.name));
    add("one text in one block", true, joined(shown).length === shown.length);
    add("texts", texts(want.timeline), texts(joined(shown)));
    add("order", want.timeline.map((t) => t.kind), joined(shown).map((t) => t.kind));
    for (const [j, card] of cards(want.timeline).entries()) {
      const c = cards(shown)[j];
      if (c === undefined) continue;
      add("tool name", card.name, c.name);
      add("tool input", card.input, c.input);
      add("tool status", card.status, c.status);
      add("tool result", card.result, c.result);
    }
    add("how the run ended", want.ended, got.ended);
    add("finish reason", want.finishReason, got.finishReason);
    add("told finished too early", want.finishedTooEarly, got.finishedTooEarly);
    // The card's name is compared above; here only whether the request points to the right card.
    add("waiting for the user", want.waitingFor, got.waitingFor.map((w) => ({ ...w, card: names.find((n) => w.card === n || w.card?.endsWith(`__${n}`) === true) ?? w.card })));
    add("tokens", want.tokens, got.tokens);
    add("model named", want.models, got.models.length === 1 ? "one" : got.models.length === 0 ? "none" : "several");
    add("client needs a snapshot", want.needsResync, got.needsResync);
  }
  return found;
}
