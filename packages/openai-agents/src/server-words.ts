/**
 * The SDK holds a call still only by its own no, and a no has a message for the model. Where the server says
 * it and no person, that message is one of these sentences. A client reads another one, and never "denied".
 */
import { NOT_RUN, RESULT_UNKNOWN } from "@silverprotocol/core";

/** What the model reads about a call that may have run before the server stopped. */
export const UNKNOWN_RESULT_TEXT = `${RESULT_UNKNOWN} It was not run again. Check before you call the tool again.`;

/** Holds a call for which the person is asked again. The model reads it only if an app resumes the run past the converter. */
const ASKING = "The server wrote this. Nobody has refused the call: it did not run, and the person is being asked again.";
const MARK = new RegExp(`^${ASKING.replace(/\./g, "\\.")} (again-[0-9a-f]{32})$`);

/** The no that keeps the new question, by its `askId`: it stands in the SDK's saved run. */
export const markFor = (askId: string): string => `${ASKING} ${askId}`;

/** The `askId` of the new question that such a no keeps. */
export const askIdIn = (message: unknown): string | undefined => (typeof message === "string" ? MARK.exec(message)?.[1] : undefined);

/**
 * The SDK's no holds two other texts as well, and a saved run doesn't say which: the reason of a person, and a
 * result that the app had saved. So a reason ends in a space, and a result never does. Neither is ever read as
 * the server's own words, whatever stands in it: one that is the same gets a line end.
 */
export const asReason = (text: string): string => `${text.trimEnd()} `;
/** The SDK's own words for a plain no. */
export const PLAIN_NO = "Tool execution was not approved.";

export const asResult = (text: string): string => (text.endsWith(" ") || text === PLAIN_NO || forClient(text) !== undefined ? `${text}\n` : text);

/** Whether the message of a stored no says that somebody refused. */
export const isRefusal = (message: unknown): boolean => message === undefined || message === PLAIN_NO || (typeof message === "string" && message.endsWith(" "));

/** What a client reads in place of a sentence of the server's, or `undefined` for any other text. */
export const forClient = (text: unknown): string | undefined => (text === UNKNOWN_RESULT_TEXT ? RESULT_UNKNOWN : askIdIn(text) !== undefined ? NOT_RUN : undefined);
