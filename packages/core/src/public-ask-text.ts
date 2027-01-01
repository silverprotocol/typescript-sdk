/** public-ask-text.ts: the words of a question as they may go out. */
import { withoutLogin } from "./address-login.js";
import { publicErrorText, untilNothingGoes } from "./error-text.js";
import { aroundWhatOpens } from "./public-link.js";

/**
 * The words of a question as they may go to clients: `[removed]` stands for a login in a link and for a known key, as in the text of a
 * failure. So a person sees that something stood there. All other words stay letter for letter, also what signs a link to a stored file:
 * the person may have to open it before the answer. A second time changes nothing.
 *
 * For the words of a refusal use {@link publicErrorText}, which takes the signature, too.
 *
 * Give the same result to `hitl.ask`, to the paused turn, and to each other place where the words go out.
 *
 * @beta
 */
export const publicAskText = (words: string): string => untilNothingGoes(words, (one) => aroundWhatOpens(one, (rest) => publicErrorText(withoutLogin(rest))));
