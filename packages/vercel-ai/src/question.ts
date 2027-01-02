/**
 * A tool that only asks the person something. The app names it once, for the normalizer and for the converter: the one asks,
 * the other takes the answer as the tool's result. Both read the question from the call, so nothing has to be stored for it.
 */
import { AgPausedAsk, approvalAskId, copyJson, ingestAgEvent, type JsonValue, publicAskSchema, publicAskText, toJsonValueSafe } from "@silverprotocol/core";
import { withoutProtoKeys, withoutSignedRequests } from "./failure-text.js";
import { hidesArguments } from "./not-shown.js";

/** What a person is asked. With a `schema`, the answer is a form's; without one, a text.
 * @beta
 */
export interface VercelQuestion {
  message: string;
  schema?: JsonValue;
}

/**
 * The tools that ask the person, by their names, each with a function that makes the question from the call's arguments. A
 * model wrote those: check them, and give undefined for a call that is no question. Not `async`: a promise counts as undefined.
 *
 * @beta
 */
export type VercelQuestionTools = Readonly<Record<string, (input: JsonValue) => VercelQuestion | undefined>>;

/**
 * The id of the question: from the call's id and what is asked, because a model or a provider can use a call's id again, and an
 * old answer must not count for another question. Made from what the call's card shows, and never more: whoever has the id can
 * try values against it. That something is missing there makes another id, too.
 */
function questionId(toolCallId: string, toolName: string, input: JsonValue): string {
  const about = { pause: "", toolName: hidesArguments(input, false) ? `${toolName} (not all shown)` : toolName, arguments: withoutSignedRequests(withoutProtoKeys(toJsonValueSafe(input))) };
  return approvalAskId(toolCallId, about).replace(/^approval_/, "question_");
}

/** Whether clients take the pause that asks this. A value nested too deep, for one, would end the turn as cut off instead. */
const canGoOut = (ask: AgPausedAsk): boolean =>
  ingestAgEvent({ type: "turn.done", turnId: "t", seq: 0, finishReason: "paused", outcome: { type: "paused", asks: [ask] } } as JsonValue)?.type === "turn.done";

/** The question of a call. None if the app doesn't name the tool, or its function gives nothing that can be asked. */
export function questionOf(tools: VercelQuestionTools | undefined, toolName: string, toolCallId: string, input: unknown): AgPausedAsk | undefined {
  if (tools === undefined || toolCallId === "" || !Object.hasOwn(tools, toolName)) return undefined;
  try {
    // As they stand after the messages were stored as JSON: the converter has only those, and both have to ask the same.
    const wrote = withoutProtoKeys(JSON.parse(JSON.stringify(input ?? {})) as JsonValue);
    const given: unknown = tools[toolName]!(copyJson(wrote));
    if (given instanceof Promise) given.catch(() => {}); // its failure must not end the process
    const { message, schema } = (given ?? {}) as Partial<VercelQuestion>;
    if (typeof message !== "string" || message.trim() === "") return undefined;
    const read = AgPausedAsk.safeParse({ askId: questionId(toolCallId, toolName, wrote), kind: schema === undefined ? "text" : "form", toolCallId, message: publicAskText(message), ...(schema !== undefined ? { schema: publicAskSchema(copyJson(schema)) } : {}) });
    return read.success && canGoOut(read.data) ? read.data : undefined;
  } catch {
    return undefined; // the call stays open, without a question
  }
}
