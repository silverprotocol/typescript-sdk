/**
 * turn-usage.ts: what an open turn of the main conversation has used so far, and what the app's own event for a failed run
 * adds to it. Claude Code gives a turn's total only with its result, and a run that throws has none.
 */
import type { AgUsage } from "@silverprotocol/core";

const COUNTS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;

/** Only what both say: a count that one of the replies did not report would make the sum too small. */
const inBoth = (a: AgUsage, b: AgUsage): AgUsage =>
  Object.fromEntries(COUNTS.flatMap((k) => (a[k] !== undefined && b[k] !== undefined ? [[k, a[k] + b[k]]] : [])));

export interface TurnUsage {
  /** A reply of the main conversation has ended. One that goes on under the same id repeats what it said before. */
  add(turnId: string, reply: string, usage: AgUsage | undefined): void;
  /** What the turn's replies and the app's event say together; undefined when neither says anything. */
  with(turnId: string, reported: AgUsage | undefined): AgUsage | undefined;
}

export function createTurnUsage(): TurnUsage {
  let turn: { readonly id: string; readonly before: AgUsage | undefined; readonly reply: string; readonly last: AgUsage } | undefined;
  const sum = (): AgUsage | undefined => (turn === undefined ? undefined : turn.before === undefined ? turn.last : inBoth(turn.before, turn.last));
  return {
    add(turnId, reply, usage) {
      const isSame = turn?.id === turnId;
      const before = !isSame ? undefined : turn?.reply === reply ? turn.before : sum();
      turn = { id: turnId, before, reply, last: usage ?? {} };
    },
    with(turnId, reported) {
      const replies = turn?.id === turnId ? sum() : undefined;
      if (replies === undefined) return reported === undefined ? undefined : { ...reported, cumulative: false };
      const all = COUNTS.flatMap((k) => (replies[k] !== undefined ? [[k, replies[k] + (reported?.[k] ?? 0)]] : []));
      return all.length > 0 ? { ...Object.fromEntries(all), cumulative: false } : undefined;
    },
  };
}
