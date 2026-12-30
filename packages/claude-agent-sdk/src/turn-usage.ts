/**
 * turn-usage.ts: what an open turn of the main conversation has used so far, and what the app's own event for a failed run
 * adds to it. Claude Code gives a turn's total only with its result, and a run that throws has none.
 */
import type { AgUsage } from "@silverprotocol/core";

/** The counts that can be added up. A total is left out: beside a reply that doesn't give one it would be too small. */
const COUNTS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "toolUseInputTokens", "serverToolRequests", "costUsd"] as const;
type Count = (typeof COUNTS)[number];

/** One count over all replies. */
interface Sum {
  readonly told: number;
  /** A reply that ended didn't give it: then the sum would be too small. */
  readonly isMissing: boolean;
  /** A reply that broke off didn't give it. The app's event tells that work, if it gives this count. */
  readonly isOpen: boolean;
}
type Sums = { readonly [K in Count]: Sum };
const sums = (of: (k: Count) => Sum): Sums => ({
  inputTokens: of("inputTokens"),
  outputTokens: of("outputTokens"),
  cacheReadTokens: of("cacheReadTokens"),
  cacheWriteTokens: of("cacheWriteTokens"),
  reasoningTokens: of("reasoningTokens"),
  toolUseInputTokens: of("toolUseInputTokens"),
  serverToolRequests: of("serverToolRequests"),
  costUsd: of("costUsd"),
});
const added = (a: Sums, b: Sums): Sums =>
  sums((k) => ({ told: a[k].told + b[k].told, isMissing: a[k].isMissing || b[k].isMissing, isOpen: a[k].isOpen || b[k].isOpen }));

export interface TurnUsage {
  /** A reply of the main conversation is over. One that goes on under the same id repeats what it said before. */
  add(turnId: string, reply: string, usage: AgUsage | undefined, brokeOff: boolean): void;
  /** What the turn's replies and the app's event say together; undefined when neither says anything. */
  with(turnId: string, reported: AgUsage | undefined): AgUsage | undefined;
}

export function createTurnUsage(): TurnUsage {
  let turn: { readonly id: string; readonly before: Sums | undefined; readonly reply: string; readonly last: Sums } | undefined;
  const all = (): Sums | undefined => (turn?.before === undefined ? turn?.last : added(turn.before, turn.last));
  return {
    add(turnId, reply, usage = {}, brokeOff) {
      const before = turn?.id !== turnId ? undefined : turn.reply === reply ? turn.before : all();
      const last = sums((k) => ({ told: usage[k] ?? 0, isMissing: usage[k] === undefined && !brokeOff, isOpen: usage[k] === undefined && brokeOff }));
      turn = { id: turnId, before, reply, last };
    },
    with(turnId, reported) {
      const replies = turn?.id === turnId ? all() : undefined;
      if (replies === undefined) return reported === undefined ? undefined : { ...reported, cumulative: false };
      const out: AgUsage = {};
      for (const k of COUNTS) {
        const { told, isMissing, isOpen } = replies[k];
        const more = reported?.[k];
        if (!isMissing && (!isOpen || more !== undefined)) out[k] = told + (more ?? 0);
      }
      if (out.costUsd !== undefined && reported?.costScope !== undefined) out.costScope = reported.costScope;
      return Object.keys(out).length > 0 ? { ...out, cumulative: false } : undefined;
    },
  };
}
