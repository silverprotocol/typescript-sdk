/**
 * public-link.ts: the links that a model or a provider names, as they may go out: a page that is cited, one that a search has read, the
 * address of a file.
 */
import { publicErrorText, untilNothingGoes, withoutKeys } from "./error-text.js";
import { isData, NAMES_AN_ADDRESS, publicNative, type ReadLimit } from "./public-native.js";

/**
 * A link as it may go out: read as {@link publicErrorText} reads a text, so `https://me:secret@a.example/x` becomes
 * `https://[removed]@a.example/x`, and `[removed]` stands for a known key, too.
 *
 * - Without a login or a key it comes back letter for letter.
 * - So does what signs a link to a stored file, and a mark where a list goes on, such as `next_page_token`: without it the link opens
 *   nothing, or the first page again. In what a failed tool gave it goes, too: use {@link publicErrorText} there.
 *
 * A second time changes nothing. `limit`: as for {@link publicNative}, for a `data:` address with a text in it.
 *
 * @beta
 */
export const publicLink = (link: string, { limit }: { limit?: ReadLimit } = {}): string =>
  isData(link) ? String(publicNative(link, { carryErrorText: true, ...(limit !== undefined ? { limit } : {}) })) : untilNothingGoes(link, (one) => aroundWhatOpens(one, publicErrorText));

/** Reads a text, and what opens a link in it is out of the way until the end: that is no secret of a user, and the reading would take it.
 *  In its place stands a number between two signs that the text doesn't have, so nobody can write one. */
export function aroundWhatOpens(text: string, reading: (text: string) => string): string {
  const used = new Set(text.match(FOR_OWN_USE));
  let code = 0xe000;
  while (used.has(String.fromCharCode(code))) code++;
  if (code > 0xf8ff) return reading(text);
  const mark = String.fromCharCode(code);
  const whole: string[] = [];
  const isSigned = signedQueries(text);
  const held = text.replace(OPENS, (all, sign: string, name: string, value: string, at: number) => ((/^aws/i.test(name) ? KEY_ID.test(value) && isSigned(at) : isWhatOpens(value)) ? `${sign}${mark}${whole.push(`${name}=${value}`) - 1}${mark}` : all));
  if (whole.length === 0) return reading(text);
  return reading(held).replace(new RegExp(`${mark}(\\d+)${mark}`, "g"), (_, i: string) => whole[Number(i)] ?? "").replaceAll(mark, "");
}
/** The signs that Unicode leaves to everybody, and that no address has. */
const FOR_OWN_USE = /[\uE000-\uF8FF]/g;
/** What signs a link, or says where a list goes on. A value ends at the next sign of a query: else each of many would be read to the end.
 * With any other word before it, as in `fb_page_token`, it can be a key. */
const OPENS = /([?&#])(awsaccesskeyid|x-(?:amz|goog)-[\w-]{1,30}|signature|sig|(?:(?:next|prev|previous|start)[-_.]?)?(?:page|next|continuation|cursor|sync)[-_.]?token)=([^?&#\s:@]*)(?=[:?]?(?:[&#\s]|$))/gi;
/** Whose signature an older link to a file in S3 has. Anywhere else it is a known form of a key, and goes. */
const KEY_ID = /^(?:AKIA|ASIA)[A-Z0-9]{16}$/;
/** Whether a signature stands in the same query as the place `at`. Asked from left to right, so that each query is read once. */
function signedQueries(text: string): (at: number) => boolean {
  let end = 0;
  let isSigned = false;
  return (at) => {
    if (at < end) return isSigned;
    let begin = at;
    while (begin > end && !/[?#\s]/.test(text[begin]!)) begin--;
    end = at + 1;
    while (end < text.length && !/[?#\s]/.test(text[end]!)) end++;
    return (isSigned = /[?&#]signature=[^&]/i.test(text.slice(begin, end)));
  };
}
/** One that holds a known key, or a token with three parts, opens more than its link. Whose signature it is, is no secret. */
function isWhatOpens(value: string): boolean {
  const rest = value.replace(/^(?:AKIA|ASIA)[A-Z0-9]{16}(?=%2F|\/)/i, "");
  return !/%(?:25)*3a/i.test(rest) && withoutKeys(rest) === rest;
}

/**
 * Whether a value is a link and nothing else, so that {@link publicLink} fits it: it has a scheme or begins with two slashes, and no blank
 * is in it, but for its ends. `member`: the name that it stands under. One such as `url`, `image_url` or `sourceUri` says it alone,
 * whatever the value looks like. What is no text is no link.
 *
 * @beta
 */
export const isLink = (value: unknown, member?: string): boolean => typeof value === "string" && ((member !== undefined && NAMES_AN_ADDRESS.test(member)) || (BEGINS_A_LINK.test(value) && !/\s/.test(value.trim())));
/** A browser reads `https:/a.example` and `https:a.example` as well. */
const BEGINS_A_LINK = /^\s*(?:[a-z][a-z0-9+.-]{0,30}:[\\/]{2}|(?:https?|wss?|ftp):|[\\/]{2})/i;

/**
 * A title or the name of a file, as it may go out. If it is a link and nothing else, as of a page without a title, it's read as
 * {@link publicLink} does. Any other title comes back word for word, also one with a link in it.
 *
 * @beta
 */
export const publicTitle = (title: string): string => (isLink(title) ? publicLink(title) : title);
