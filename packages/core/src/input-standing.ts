/**
 * input-standing.ts: how an input stands, read from the fold (SPEC §4). The
 * order of the questions is here and nowhere else.
 */
import type { AgInputRecord, AgReduceResult, AgTurnRecord } from "./agjson.js";

/**
 * How an input stands, and what says so.
 *
 * @beta
 */
export interface InputStanding {
  /** `working`: a turn of it is open, or work it started still runs. `waiting`: it waits for an answer to `asks`.
   *  `unknown`: nobody reported enough to tell, which is not the same as ended. */
  standing: "working" | "waiting" | "unknown" | "ended";
  /** The turns that belong to it, as far as the fold holds them. An input that ended ended as their outcomes say. */
  turns: AgTurnRecord[];
  /** `false` when a turn of it is missing in `turns`, or no report says which turns it has. */
  allTurns: boolean;
  /** The host's last report on it. */
  record?: AgInputRecord;
}

/**
 * How the input `inputId` stands in this fold. It is never final: a later
 * report can change it.
 *
 * Only `ended` says that an input has ended. A stream that closed, a turn that
 * is done, or a list that nobody reported does not.
 *
 * @beta
 */
export function inputStanding(result: Pick<AgReduceResult, "turns" | "inputs">, inputId: string): InputStanding {
  const record = result.inputs?.find((one) => one.inputId === inputId);
  const reported = new Set(record?.turnIds);
  const turns = result.turns.filter((turn) => reported.has(turn.turnId) || turn.inputIds?.includes(inputId) === true);
  const held = new Set(turns.map((turn) => turn.turnId));
  const of = (standing: InputStanding["standing"]): InputStanding => ({
    standing,
    turns,
    allTurns: record?.turnIds !== undefined && [...reported].every((turnId) => held.has(turnId)),
    ...(record !== undefined ? { record } : {}),
  });
  if (turns.some((turn) => turn.outcome === undefined) || (record?.running?.length ?? 0) > 0) return of("working");
  if ((record?.asks?.length ?? 0) > 0) return of("waiting");
  if (record?.running === undefined || record.asks === undefined) return of("unknown");
  // Nothing says which turns it has: one may still come, or have come unseen. An empty list says that it has none.
  if (turns.length === 0 && record.turnIds === undefined) return of("unknown");
  return of("ended");
}
