/**
 * open-calls.ts: the calls that wait for a result from the client, read from
 * the fold (SPEC §7). The count is here and nowhere else.
 */
import type { AgReduceResult } from "./agjson.js";

/**
 * A call that a paused turn left to the client and that has no result yet.
 *
 * @beta
 */
export interface OpenCall {
  toolCallId: string;
  /** The last turn that paused for it. */
  turnId: string;
}

/**
 * The calls that wait for a result from the client, in the order of the turns
 * that paused for them.
 *
 * A call is open from a paused turn that lists it in `openCalls` until a later
 * turn holds its result. A result so far (`preliminary`) doesn't end that, and
 * a later paused turn that lists the call opens it again. A nested turn, that
 * of a second agent for example, stands where the turn at its top stands.
 *
 * Two threads in one fold are counted apart. Two calls with one id in one
 * thread can't be told apart: a finished result for that id in a later turn ends
 * the wait for both.
 *
 * This is what the conversation says, not what the server holds: a server can
 * have ended a call without a word in the stream. It then refuses the result as
 * `not-open`.
 *
 * @beta
 */
export function openCalls(result: Pick<AgReduceResult, "messages" | "turns">): OpenCall[] {
  const byId = new Map(result.turns.map((turn, at) => [turn.turnId, { turn, at }]));
  /** The turn at the top. A parent can stand after its nested turn in a stored list, and one that is missing ends the way up. */
  const topOf = (turnId: string | undefined) => {
    let found = turnId === undefined ? undefined : byId.get(turnId);
    for (const seen = new Set<unknown>(); found !== undefined && !seen.has(found); ) {
      seen.add(found);
      const parent = found.turn.parentTurnId === undefined ? undefined : byId.get(found.turn.parentTurnId);
      if (parent === undefined) break;
      found = parent;
    }
    return found;
  };
  // An id counts within its conversation: a fold can hold more than one.
  const keyOf = (threadId: string, toolCallId: string): string => JSON.stringify([threadId, toolCallId]);

  const lastResult = new Map<string, number>();
  for (const { turnId, content } of result.messages) {
    if (!content.some((block) => block.type === "tool-result")) continue;
    const top = topOf(turnId);
    if (top === undefined) continue; // no turn: nothing says that it came later
    for (const block of content) {
      if (block.type !== "tool-result" || block.preliminary === true) continue;
      const key = keyOf(top.turn.threadId, block.toolCallId);
      lastResult.set(key, Math.max(top.at, lastResult.get(key) ?? -1));
    }
  }

  const open = new Map<string, { at: number; call: OpenCall }>();
  for (const { turnId, outcome } of result.turns) {
    if (outcome?.type !== "paused") continue;
    const top = topOf(turnId)!;
    for (const { toolCallId } of outcome.openCalls ?? []) {
      const key = keyOf(top.turn.threadId, toolCallId);
      const before = open.get(key);
      if (before === undefined || before.at <= top.at) open.set(key, { at: top.at, call: { toolCallId, turnId } });
    }
  }
  return [...open]
    .filter(([key, { at }]) => (lastResult.get(key) ?? -1) <= at)
    .sort(([, a], [, b]) => a.at - b.at)
    .map(([, { call }]) => call);
}
