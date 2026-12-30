/**
 * question-form.ts: Claude Code's tool `AskUserQuestion`. Its questions are a form with the choices of each, and the
 * filled form is what the tool takes as answers.
 */
import { type AgPausedAsk, approvalAskId, type JsonValue, publicAsk } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** The tool's name. */
export const QUESTION = "AskUserQuestion";

interface Question { readonly text: string; readonly takesMore: boolean; readonly header: JsonValue | undefined; readonly choices: JsonValue[] }

/** The questions that can be read, in their order. */
function questionsOf(input: unknown): Question[] {
  const given = isObject(input) && Array.isArray(input["questions"]) ? input["questions"] : [];
  return given.flatMap((q): Question[] => {
    if (!isObject(q) || typeof q["question"] !== "string") return [];
    const options = Array.isArray(q["options"]) ? q["options"] : [];
    const choices = options.flatMap((o): JsonValue[] => (isObject(o) && typeof o["label"] === "string" ? [{ const: o["label"], ...(typeof o["description"] === "string" ? { description: o["description"] } : {}) }] : []));
    return [{ text: q["question"], takesMore: q["multiSelect"] === true, header: q["header"], choices }];
  });
}

/** The form's schema: one property for each question, named by its text. Undefined where no question can be read, or two have one text. */
export function questionSchema(input: unknown): JsonValue | undefined {
  const questions = questionsOf(input);
  const names = questions.map((q) => q.text);
  if (names.length === 0 || new Set(names).size !== names.length || names.includes("__proto__")) return undefined;
  const properties = questions.map(({ text, takesMore, header, choices }): [string, JsonValue] => {
    // Claude Code takes an answer in the person's own words for every question, so the last entry is one.
    const one: { [k: string]: JsonValue } = { anyOf: [...choices, { type: "string", minLength: 1 }] };
    const read: { [k: string]: JsonValue } = takesMore ? { type: "array", minItems: 1, items: one } : one;
    return [text, typeof header === "string" ? { title: header, ...read } : read];
  });
  return { type: "object", properties: Object.fromEntries(properties), required: names };
}

/** The questions by the names that a client sees: a login in the address of a question goes out nowhere. */
function byShownName(input: unknown): Map<string, string> {
  const schema = questionSchema(input);
  const own = isObject(schema) && isObject(schema["properties"]) ? Object.keys(schema["properties"]) : [];
  const { schema: shown } = publicAsk({ schema: schema ?? null });
  const names = isObject(shown) && isObject(shown["properties"]) ? Object.keys(shown["properties"]) : [];
  return new Map(names.flatMap((name, i): [string, string][] => (own[i] !== undefined ? [[name, own[i]]] : [])));
}

/**
 * What the tool takes, from a person's reply: a text for each question, and nothing beside them. The reply is the filled
 * form, or `{ answers }` as the tool has it. Several choices are one text there, with commas between them.
 */
export function questionAnswers(input: unknown, reply: JsonValue | undefined): Json | undefined {
  const questions = questionsOf(input);
  const names = questions.map((q) => q.text);
  if (names.length === 0 || !isObject(reply)) return undefined;
  /** A list holds one choice where the question allows one. */
  const most = (name: string): number => (questions.some((q) => q.text === name && q.takesMore) ? Infinity : 1);
  const isOfTheTool = !names.includes("answers") && Object.keys(reply).length === 1 && isObject(reply["answers"]);
  const given = isOfTheTool ? reply["answers"] : reply;
  if (!isObject(given)) return undefined;
  const shown = byShownName(input);
  const read = Object.entries(given).map(([seen, v]): [string, JsonValue] => {
    const name = names.includes(seen) ? seen : (shown.get(seen) ?? seen);
    return [name, Array.isArray(v) && v.length > 0 && v.length <= most(name) && v.every((x) => typeof x === "string" && x !== "") ? v.join(", ") : v];
  });
  const fits = names.every((name) => read.some(([one]) => one === name)) && new Set(read.map(([name]) => name)).size === read.length && read.every(([name, v]) => names.includes(name) && typeof v === "string" && v !== "");
  return fits ? Object.fromEntries(read) : undefined;
}

/** The id of the question that a parked call puts, the same in the stream and in the converter: another call, or one of another
 *  session, has another id. Claude Code reports one pause again under a new result, so the session stands for the pause. */
export function askIdOfParked(sessionId: unknown, { id, name, input }: { readonly id: string; readonly name: unknown; readonly input: JsonValue | undefined }): string {
  return approvalAskId(id, { pause: typeof sessionId === "string" ? sessionId : "", toolName: typeof name === "string" ? name : "", arguments: input ?? null });
}

/** The question that a call puts to a person: a form for Claude Code's own questions, else an approval. */
export function askForCall({ id, name, input, askId }: { readonly id: string; readonly name: unknown; readonly input: unknown; readonly askId: string }): AgPausedAsk {
  const schema = name === QUESTION ? questionSchema(input) : undefined;
  return publicAsk<AgPausedAsk>({ askId, kind: schema !== undefined ? "form" : "approval", toolCallId: id, ...(schema !== undefined ? { schema } : {}) });
}
