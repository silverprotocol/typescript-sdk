/** What OpenAI warns of before a computer action, for example a page that tries to give the model orders. */
import { publicErrorText } from "@silverprotocol/core";

/** Says whose words follow. */
const WARNS = "OpenAI warns about this action:";
/** Says that there is a warning, where OpenAI gives no words for it or in a form that this package can't read. */
const WARNS_ONLY = "OpenAI warns about this action. The reason can't be shown.";
/** A question is for reading: so many warnings, and so much of each. The call has all of it. */
const MOST = 10;
const LONGEST = 500;

/** One warning on one line, so that no line of it reads like a sentence of the app. Cut last: half a key is not found. */
function oneLine(words: string): string {
  const line = publicErrorText(words).split(/[\n\r\v\f\u0085\u2028\u2029]+/).map((part) => part.trim()).filter((part) => part !== "").join(" ");
  return line.length > LONGEST ? `${line.slice(0, LONGEST).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

const member = (v: unknown, name: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined);

/** The warnings on a call's item, as they came. The SDK keeps them in `providerData`. */
export function warningsOn(rawItem: unknown): unknown {
  if (member(rawItem, "type") !== "computer_call") return undefined;
  const own = member(rawItem, "providerData");
  const found = member(own, "pending_safety_checks") ?? member(own, "pendingSafetyChecks") ?? undefined;
  return Array.isArray(found) && found.length === 0 ? undefined : found;
}

/** What the person who is asked should read: OpenAI's words, without known forms of keys, one warning on a line. */
export function warningText(found: unknown): string | undefined {
  if (found === undefined) return undefined;
  const lines = (Array.isArray(found) ? found : [found]).flatMap((check: unknown) => {
    const words = [member(check, "message"), member(check, "code")].find((v): v is string => typeof v === "string" && v.trim() !== "");
    return words === undefined ? [] : [oneLine(words)];
  });
  const each = [...new Set(lines)];
  if (each.length === 0) return WARNS_ONLY;
  return [WARNS, ...each.slice(0, MOST), ...(each.length > MOST ? [`and ${each.length - MOST} more`] : [])].join("\n");
}

/** What a question says, with the warning after it. */
export const withWarning = (own: string | undefined, warning: string | undefined): { message?: string } =>
  warning === undefined || own?.includes(warning) === true ? (own !== undefined ? { message: own } : {}) : { message: own !== undefined && own !== "" ? `${own}\n${warning}` : warning };
