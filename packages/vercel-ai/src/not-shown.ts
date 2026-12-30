/** What a question says when the card of its call doesn't show all that the tool gets. */
import { toJsonValueSafeWithIssues, type JsonValue } from "@silverprotocol/core";
import { withoutSignedRequests } from "./failure-text.js";

/** The same words as in every package. They never say what is missing. */
export const NOT_ALL_SHOWN = "Not all details of this call can be shown. If you say yes, it runs with those too.";

/** What clients never get, at any depth. */
const holdsUnshown = (root: unknown): boolean => {
  const open = [root];
  while (open.length > 0) {
    const one = open.pop();
    if (typeof one === "number" && !Number.isFinite(one)) return true;
    if (typeof one !== "object" || one === null) continue;
    if (Object.hasOwn(one, "__proto__")) return true;
    for (const inner of Object.values(one)) open.push(inner);
  }
  return false;
};

const isCut = (value: JsonValue): boolean => JSON.stringify(withoutSignedRequests(value)) !== JSON.stringify(value);

/** Whether clients get less of these arguments than the tool does. It is decided with what makes the card, so that the two can't
 *  disagree. In doubt, yes. */
export function hidesArguments(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  try {
    // What goes out in another form is not missing.
    const { value, issues } = toJsonValueSafeWithIssues(input);
    // The input itself is walked only where it has an end: the check before finds a circle.
    return issues.some(({ kind }) => kind !== "bigint") || holdsUnshown(input) || isCut(value);
  } catch {
    return true;
  }
}
