/** Whether a call's arguments are what a person allowed. */
import { sameArguments } from "@silverprotocol/core";

type Rec = { readonly [k: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
/** As JSON has it: a member that is undefined isn't there. */
const json = (v: unknown): unknown => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** What a person allowed: the input that the question had, or the one that the person wrote in its place. */
export interface Approved {
  /** What the app's hook had when it asked. */
  input: unknown;
  edit?: unknown;
  /** What the model wrote. Without it, an edit runs only as it is. */
  written?: unknown;
}

/** Whether `got` is the edit, and beside it only what the app itself had added before the question. What the model wrote and the person
 *  took out stays out. In a list, where places move, nothing may be added. */
function isEdit(got: unknown, edit: unknown, input: unknown, written: unknown): boolean {
  if (!isRec(edit)) return sameArguments(got, edit, { isWritten: true }); // the tool's schema hasn't fitted an edit yet
  if (!isRec(got)) return false;
  const of = (v: unknown, k: string): unknown => (isRec(v) && Object.hasOwn(v, k) ? v[k] : undefined);
  const isAdded = (k: string): boolean => isRec(input) && Object.hasOwn(input, k) && isRec(written) && !Object.hasOwn(written, k) && sameArguments(got[k], input[k]);
  return Object.keys(edit).every((k) => Object.hasOwn(got, k) && isEdit(got[k], edit[k], of(input, k), of(written, k))) && Object.keys(got).every((k) => Object.hasOwn(edit, k) || isAdded(k));
}

/** Whether `args`, what the tool would get, are what a person allowed. What can't be read isn't. */
export function isApproved(args: unknown, approved: Approved): boolean {
  if (approved.edit === undefined) return sameArguments(args, approved.input);
  if (!sameArguments(args, args)) return false; // no JSON
  try {
    const [got, input, edit, written] = [args, approved.input, approved.edit, approved.written].map(json);
    return isRec(edit) && isEdit(got, edit, input, written);
  } catch {
    return false;
  }
}

/** What a call's result says that wasn't run. It doesn't ask for another try: a value that is new each time would never be approved. */
export const NOT_APPROVED = "This call was not run: its arguments are not the ones that were approved.";

/** The last check before a tool runs: it lets only the approved arguments through. Call it after every hook of your own.
 * @beta
 */
export type PiApprovalCheck = (context: { readonly args: unknown }) => Promise<{ block: true; reason: string } | undefined>;

export const checkOf = (approved: Approved): PiApprovalCheck => async ({ args }) => (isApproved(args, approved) ? undefined : { block: true, reason: NOT_APPROVED });

/**
 * For a `beforeToolCall` hook that waits for the person: make the check before you ask, with the hook's `args`, and return what it
 * gives after the yes, as the last thing of the hook. If the arguments have changed since, the tool doesn't run.
 *
 * It can't see what a tool does with its arguments inside. A call that you park gets its check from `createPiInput()`.
 *
 * @beta
 */
export function onlyApproved(args: unknown): PiApprovalCheck {
  let input: unknown;
  let isRead = false;
  try {
    input = json(args); // a copy: the hook can change `args` itself
    isRead = true;
  } catch {
    // Arguments that can't be read can't be compared, so the call doesn't run.
  }
  return async (context) => (isRead ? checkOf({ input })(context) : { block: true, reason: NOT_APPROVED });
}
