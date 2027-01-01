/** What the person who is asked has to read beside the question: what OpenAI warns of before a computer action, for example a page that
 *  tries to give the model orders, and that a call has arguments that can't be shown. */
import { NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, publicErrorText } from "@silverprotocol/core";

/** Says whose words follow. */
const WARNS = "OpenAI warns about this action:";
/** Says that there is a warning, where OpenAI gives no words for it or in a form that this package can't read. */
const WARNS_ONLY = "OpenAI warns about this action. The reason can't be shown.";
const LEVELS = 900;

const LARGE = /[eE]\+?\d{3}|\d{200}/;

/** A number as its digits and a power of ten, so that two ways to write the same one are equal. */
function plainNumber(written: string): string {
  const [size = "", power = "0"] = written.replace(/^-/, "").toLowerCase().split(/e(?=[+-]?\d+$)/);
  const [whole = "", part = ""] = size.split(".");
  const digits = whole + part;
  let from = 0;
  let to = digits.length;
  while (from < to && digits[from] === "0") from++;
  while (to > from && digits[to - 1] === "0") to--;
  return from === to ? "0" : `${written.startsWith("-") ? "-" : ""}${digits.slice(from, to)}e${Number(power) - part.length + digits.length - to}`;
}

/** A JSON text with nothing in its strings. A loop, since a pattern fails on a string with millions of escapes. */
function withoutStrings(text: string): string {
  const parts: string[] = [];
  let from = 0;
  for (let open = text.indexOf('"'); open !== -1; open = text.indexOf('"', from)) {
    let close = open;
    let escapes: number;
    do {
      close = text.indexOf('"', close + 1);
      if (close === -1) return parts.join(""); // no JSON text ends like this
      escapes = 0;
      while (text[close - 1 - escapes] === "\\") escapes++;
    } while (escapes % 2 === 1);
    parts.push(text.slice(from, open), '""');
    from = close + 1;
  }
  return parts.join("") + text.slice(from);
}

/** Whether a card has other arguments than this text says. The text itself goes back to OpenAI and on to the server. */
function readsOtherwise(text: string, value: unknown): boolean {
  const bare = withoutStrings(text);
  for (const [written] of bare.matchAll(/-?\d[\d.eE+-]*/g)) if (plainNumber(written) !== plainNumber(String(Number(written)))) return true;
  let names = 0;
  for (const open = [value]; open.length > 0; ) {
    const one = open.pop();
    if (typeof one !== "object" || one === null) continue;
    if (!Array.isArray(one)) names += Object.keys(one).length;
    for (const inside of Object.values(one)) open.push(inside);
  }
  return names !== bare.split(":").length - 1;
}

/** Whether a client sees less of a call's arguments than the tool gets, or something else. If they can't be compared, yes. */
export function hidesArguments(rawItem: unknown): boolean {
  try {
    return comparesOtherwise(rawItem);
  } catch {
    // Not known to happen. A question that says too much is better than none.
    return true;
  }
}

function comparesOtherwise(rawItem: unknown): boolean {
  const text = member(rawItem, "arguments") ?? member(member(rawItem, "providerData"), "arguments");
  if (text === undefined || text === null || text === "") return false; // there are none
  if (typeof text !== "string") return true; // of a kind that no card has
  let layer: unknown[];
  try {
    layer = [JSON.parse(text)];
  } catch {
    return true; // a card has nothing of it
  }
  if (member(rawItem, "type") === "hosted_tool_call" && readsOtherwise(text, layer[0])) return true;
  // A quick look first: most need no second reading.
  if (!text.includes("__proto__") && !text.includes("\\u") && text.length <= 2 * LEVELS && !LARGE.test(text)) return false;
  for (let level = 1; layer.length > 0; level++) {
    if (layer.some((one) => typeof one === "number" && !Number.isFinite(one))) return true;
    const inside = layer.filter((one): one is object => typeof one === "object" && one !== null);
    if (inside.length > 0 && level > LEVELS) return true;
    if (inside.some((one) => Object.hasOwn(one, "__proto__"))) return true;
    layer = inside.flatMap((one) => Object.values(one) as unknown[]);
  }
  return false;
}

/** A question is for reading: so many warnings, and so much of each. The call has all of it. */
const MOST = 10;
const LONGEST = 500;

/** One warning on one line, so that no line of it reads like a sentence of the app. Cut last: half a key is not found. */
function oneLine(words: string): string {
  const line = publicErrorText(words).split(/[\n\r\v\f\u0085\u2028\u2029]+/).map((part) => part.trim()).filter((part) => part !== "").join(" ");
  return line.length > LONGEST ? `${line.slice(0, LONGEST).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

const member = (v: unknown, name: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined);

/** The warnings on a call's item, as they came. The SDK keeps them in `providerData`. For any other call: our own, if it needs one. */
export function warningsOn(rawItem: unknown): unknown {
  if (member(rawItem, "type") !== "computer_call") return hidesArguments(rawItem) ? hidesArguments : undefined;
  const own = member(rawItem, "providerData");
  const found = member(own, "pending_safety_checks") ?? member(own, "pendingSafetyChecks") ?? undefined;
  return Array.isArray(found) && found.length === 0 ? undefined : found;
}

/** What the person who is asked should read: OpenAI's words, without known forms of keys, one warning on a line. */
export function warningText(found: unknown, isClients = false): string | undefined {
  if (found === undefined) return undefined;
  if (found === hidesArguments) return isClients ? NOT_ALL_SHOWN_TO_CLIENT : NOT_ALL_SHOWN;
  const lines = (Array.isArray(found) ? found : [found]).flatMap((check: unknown) => {
    const words = [member(check, "message"), member(check, "code")].find((v): v is string => typeof v === "string" && v.trim() !== "");
    return words === undefined ? [] : [oneLine(words)];
  });
  const each = [...new Set(lines)];
  if (each.length === 0) return WARNS_ONLY;
  return [WARNS, ...each.slice(0, MOST), ...(each.length > MOST ? [`and ${each.length - MOST} more`] : [])].join("\n");
}

/** What a question says, with the warning after it. */
export function withWarning(own: string | undefined, warning: string | undefined): { message?: string } {
  // The two sentences on one call would contradict each other. The one for a client's call holds.
  if (warning === NOT_ALL_SHOWN && own?.includes(NOT_ALL_SHOWN_TO_CLIENT) === true) return { message: own };
  if (warning === NOT_ALL_SHOWN_TO_CLIENT && own?.includes(NOT_ALL_SHOWN) === true) return { message: own.replace(NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT) };
  return warning === undefined || own?.includes(warning) === true ? (own !== undefined ? { message: own } : {}) : { message: own !== undefined && own !== "" ? `${own}\n${warning}` : warning };
}
