/**
 * not-all-shown.ts: what a question says at its end when the card of its call doesn't show all that the tool gets. One text for every
 * package, so that a client can look for it. It never says what is missing, nor why.
 */
/**
 * The end of a question for a call that the server runs after a yes, when the card lacks some of its details.
 *
 * @beta
 */
export const NOT_ALL_SHOWN = "Not all details of this call can be shown. If you say yes, it runs with those too.";

/**
 * The same for a call that the client runs itself: nobody can run what isn't shown.
 *
 * @beta
 */
export const NOT_ALL_SHOWN_TO_CLIENT = "Not all details of this call can be shown, so it shouldn't run. Please say no.";

/** Whether the words of a question hold one of the two. An app can add words of its own after it. */
export const saysNotAllShown = (words: unknown): boolean => typeof words === "string" && (words.includes(NOT_ALL_SHOWN) || words.includes(NOT_ALL_SHOWN_TO_CLIENT));
