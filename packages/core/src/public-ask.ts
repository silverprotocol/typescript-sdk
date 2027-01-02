/**
 * public-ask.ts: the addresses and the words in a question. A client puts an address behind a button, so a person is only sent to a
 * web address, and no login that stands in an address goes out, nor a known key in the words.
 */
import { addressWithoutLogin, changeTexts, hasLogin, REMOVED, withoutLogin } from "./address-login.js";
import type { AgPausedAsk, JsonValue } from "./agjson.js";
import { asUrl, schemeOf } from "./as-url.js";
import { NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT } from "./not-all-shown.js";
import { publicErrorText, untilNothingGoes } from "./error-text.js";
import { aroundWhatOpens } from "./public-link.js";
import { withoutKeysInParameters } from "./public-native.js";
import { toJsonValueSafe } from "./wire.js";

/** What an answer brings back or is found by, and what an event of a question is found by. It stays byte for byte. */
const STAYS: ReadonlySet<string> = new Set(["type", "turnId", "messageId", "askId", "kind", "toolCallId", "requestState", "inputKey", "token", "expiresAt"]);
/** What a person reads before the answer. */
const WORDS: ReadonlySet<string> = new Set(["message", "reason"]);
/** The members of a sign-in that hold an address and nothing else. */
const ADDRESSES: ReadonlySet<string> = new Set(["authorizationUrl", "tokenUrl"]);
/** Others that do. Only with a blank in them they read otherwise than a text. */
const NAMES_AN_ADDRESS = /(?:url|uri|endpoint|issuer)$/i;
/** Lists whose entries have an `id` that an answer names. */
const WITH_IDS: ReadonlySet<string> = new Set(["choices", "grantModes"]);

/** The forms of a `url` that must not go out, the longest first, and whether it is an address at all. */
function refused(url: string): { forms: readonly string[]; isAddress: boolean } {
  // A plain word, as `form` or `string`, can be the value of anything, and leads nowhere.
  // One that begins with `//` has only no scheme, and is as easy to know in a text as one that has.
  const read = asUrl(url);
  if (read === undefined) return { forms: /[/\\.:@?#]/.test(url) ? [url, url.trim()] : [], isAddress: /^\s*\/\/[^\s/]/.test(url) };
  if ((read.protocol === "https:" || read.protocol === "http:") && !hasLogin(url.trim())) return { forms: [], isAddress: true };
  return { forms: [...new Set([url, url.trim(), read.href, read.href.replace(/\/$/, "")])].sort((a, b) => b.length - a.length), isAddress: true };
}

/**
 * The words of a question as they may go to clients: `[removed]` stands for a login in a link and for a known key, as in the text of a
 * failure. So a person sees that something stood there. All other words stay letter for letter, also what signs a link to a stored file:
 * the person may have to open it before the answer. A second time changes nothing.
 *
 * For the words of a refusal use {@link publicErrorText}, which takes the signature, too.
 *
 * {@link publicAsk} does it for a question's `message` and `reason`, and for what its `choices` and `grantModes` say. Call this one where the same words go out in another place too, for
 * example in the input of a framework's own call for a question.
 *
 * @beta
 */
export function publicAskText(words: string): string {
  // What core itself says of an approval at the end stays whole, whatever stands before it.
  const own = [NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT].find((sentence) => words.endsWith(sentence)) ?? "";
  return readWords(words.slice(0, words.length - own.length)) + own;
}
const readWords = (words: string): string => untilNothingGoes(words, (one) => aroundWhatOpens(one, (rest) => publicErrorText(withoutLogin(rest))));

/** The links that a person opens to sign in. They go out as they were made. */
const A_PERSON_OPENS: ReadonlySet<string> = new Set(["authorizationurl", "authuri", "verificationuri"]);
/** An address of the web and nothing else, by the reader of addresses itself: no id, no permission and no text. */
const isWebAddress = (text: string): boolean => !/\s/.test(text.trim()) && /^https?:$/.test(schemeOf(text) ?? "");
/**
 * A part of a question in which each address that stands alone is read: a login in it goes, a known key, and a value under a name such as
 * `api_key`, as {@link publicNative} reads one. What signs a link to a stored file stays. So do the links that a person opens to sign in, `authorizationUrl`, `authUri` and `verificationUri`, and every other value: an id, the name of a permission, a text.
 *
 * Call it for the setup of a sign-in and for the `metadata` of a question, and where the same part goes out in another place too. `stays`:
 * names of members of `part` that are left as they are. `isSignIn`: it is the setup of a sign-in, whose `url` a person opens, too.
 * It never throws.
 *
 * @beta
 */
export function publicAskAddresses(part: JsonValue, stays?: ReadonlySet<string>, { isSignIn = false }: { readonly isSignIn?: boolean } = {}): JsonValue {
  return readAddresses(part, stays, isSignIn);
}
/** `open`: the address of the question itself, which stays in a copy, too. */
function readAddresses(part: JsonValue, stays: ReadonlySet<string> | undefined, isSignIn: boolean, open?: JsonValue): JsonValue {
  const walk = (v: JsonValue, kept?: ReadonlySet<string>): JsonValue => {
    try {
      if (typeof v === "string") return v !== open && isWebAddress(v) ? untilNothingGoes(withoutLogin(v), withoutKeysInParameters) : v;
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (typeof v !== "object" || v === null) return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => {
        const name = k.toLowerCase().replace(/[-_]/g, "");
        return [k, kept?.has(k) || (typeof x === "string" && (A_PERSON_OPENS.has(name) || (isSignIn && name === "url"))) ? x : walk(x)];
      }));
    } catch {
      return REMOVED; // nested deeper than anything can read
    }
  };
  return walk(part, stays);
}
/** What a person's answer is checked by or brings back: no text to read. */
const VALUES_OF_A_FORM: ReadonlySet<string> = new Set(["default", "const", "enum", "pattern", "example", "examples"]);
/** Members whose own members are named by the form, so that a field can be called `title`. */
const FIELDS_OF_A_FORM: ReadonlySet<string> = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
/**
 * The `schema` of a question's form as it may go to clients: each `title` and `description` in it, at any depth, is read like the question's
 * words, by {@link publicAskText}. All else stays as it came, since an answer brings it back or is checked by it: the names of the
 * fields, and every `default`, `const`, `enum`, `pattern` and example. It never throws.
 *
 * @beta
 */
export function publicAskSchema(schema: JsonValue): JsonValue {
  try {
    if (Array.isArray(schema)) return schema.map(publicAskSchema);
    if (typeof schema !== "object" || schema === null) return schema;
    return Object.fromEntries(
      Object.entries(schema).map(([k, v]) => {
        if (VALUES_OF_A_FORM.has(k)) return [k, v];
        if (typeof v === "string") return [k, k === "title" || k === "description" ? publicAskText(v) : v];
        if (FIELDS_OF_A_FORM.has(k) && typeof v === "object" && v !== null && !Array.isArray(v)) return [k, Object.fromEntries(Object.entries(v).map(([name, field]) => [name, publicAskSchema(field)]))];
        return [k, publicAskSchema(v)];
      }),
    );
  } catch {
    return REMOVED; // nested deeper than anything can read
  }
}

/**
 * A question as it may go to clients. Four rules, and the question itself always goes out:
 *
 * - **Its `url`** goes out only as `http:` or `https:` and without a login, as `URL` reads it, not by its first letters; nor may
 *   an address in its query have one. Any
 *   other one is left out, also a relative one, one without a scheme and one that is no text. It then stands nowhere else in the question:
 *   `[removed]` takes its place in every text, at any depth and in the names of members. If it was no address at all, only a
 *   text that is the same is replaced, and no name; a plain word is replaced nowhere.
 * - **An address with a user name or a password in it** goes out in no member, for example as an `authorizationUrl` or a
 *   `tokenUrl`, nor inside another address. `[removed]` takes its place, also in a longer text. Any other address stays, of
 *   whatever kind.
 * - **Any other address in its `authConfig` and `metadata`** that stands alone holds no known key: see {@link publicAskAddresses}.
 * - **Its words,** `message`, `reason` and the texts of `choices` and `grantModes`, hold no known key either: see {@link publicAskText}. So do
 *   the titles and descriptions in a form's `schema`: see {@link publicAskSchema}.
 *
 * What an answer brings back is never touched, also where it holds such an address: the ids, `requestState` and `token`. Two
 * names of one object that both become `[removed]` are numbered. It returns a copy, never throws, and leaves out a member
 * that throws when it is read. Of an object that can't be read at all, an empty one is left, and that is no question: check the
 * result by its schema before you send it, if you didn't build the question yourself.
 *
 * `stays` names the members of `metadata` that go out as they came: a call that the question is about, for example. Its arguments stand
 * on the call's own card as well, and a person has to read the same in both places.
 *
 * `comesBack` names those that a client can send back as its answer. They lose a login and nothing else, or the answer would be another.
 *
 * The limit: a refused `url` is found as it was written and as `URL` writes it. In another spelling, for example escaped or
 * split over two members, it isn't.
 *
 * {@link readHostReport} does this for a question that an app reports. A package calls it for one that it makes from the
 * framework's own events, and gives the same result to `hitl.ask` and to the paused turn. It also takes any other object
 * that is made from the same request.
 *
 * @beta
 */
export function publicAsk<Ask extends object>(ask: Ask, { stays, comesBack }: { readonly stays?: readonly string[]; readonly comesBack?: readonly string[] } = {}): Ask {
  const read = toJsonValueSafe(ask);
  if (typeof read !== "object" || read === null || Array.isArray(read)) return {} as unknown as Ask;
  const { url } = read;
  const { forms, isAddress } = typeof url === "string" ? refused(url) : { forms: [], isAddress: true };
  const text = (v: string): string => withoutLogin(forms.includes(v) ? REMOVED : isAddress ? forms.reduce((left, form) => left.replaceAll(form, REMOVED), v) : v);
  const name = isAddress ? text : withoutLogin;
  const out = Object.entries(read).flatMap(([k, v]): [string, JsonValue][] => {
    if (STAYS.has(k)) return [[k, v]];
    if (k === "url") return typeof v !== "string" || asUrl(v) === undefined || forms.length > 0 ? [] : [[k, v]];
    if (WORDS.has(k) && typeof v === "string") return [[k, publicAskText(text(v))]];
    if (k === "authConfig" && typeof v === "object" && v !== null && !Array.isArray(v)) {
      const kept = Object.fromEntries(Object.entries(v).map(([name, x]) => [name, typeof x === "string" && (ADDRESSES.has(name) || (NAMES_AN_ADDRESS.test(name) && /\s/.test(x))) ? addressWithoutLogin(x, { signIn: name === "authorizationUrl" }) : x]));
      return [[k, readAddresses(changeTexts(kept, text, name), undefined, true, url)]];
    }
    if (WITH_IDS.has(k)) return [[k, readLabels(changeTexts(v, text, name, ID))]];
    if (k === "schema") return [[k, publicAskSchema(changeTexts(v, text, name))]];
    if (k !== "metadata") return [[k, changeTexts(v, text, name)]];
    const kept = stays !== undefined ? new Set(stays) : undefined;
    return [[k, readAddresses(changeTexts(v, text, name, kept), new Set([...(stays ?? []), ...(comesBack ?? [])]), false, url)]];
  });
  return Object.fromEntries(out) as unknown as Ask;
}
/** A question that an app has stored, with its words read as in {@link publicAsk}, and nothing else changed. */
export function withPublicWords(ask: AgPausedAsk): AgPausedAsk {
  const out = { ...ask };
  if (out.message !== undefined) out.message = publicAskText(out.message);
  if (out.reason !== undefined) out.reason = publicAskText(out.reason);
  if (out.schema !== undefined) out.schema = publicAskSchema(out.schema as JsonValue) as typeof out.schema;
  if (out.choices !== undefined) out.choices = readLabels(out.choices) as typeof out.choices;
  if (out.grantModes !== undefined) out.grantModes = readLabels(out.grantModes) as typeof out.grantModes;
  return out;
}
const ID: ReadonlySet<string> = new Set(["id"]);
/** What each entry of a list says to the person. Its `value` can come back with an answer, so that is no text to read. */
const readLabels = (list: JsonValue): JsonValue =>
  !Array.isArray(list)
    ? list
    : list.map((one) =>
        typeof one !== "object" || one === null || Array.isArray(one) ? one : Object.fromEntries(Object.entries(one).map(([k, v]) => [k, (k === "label" || k === "description") && typeof v === "string" ? publicAskText(v) : v])),
      );
