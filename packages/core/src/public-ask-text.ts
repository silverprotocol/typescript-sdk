/** public-ask-text.ts: the words of a question as they may go out. */
import type { JsonValue } from "./agjson.js";
import { REMOVED, withoutLogin } from "./address-login.js";
import { schemeOf } from "./as-url.js";
import { publicErrorText, untilNothingGoes } from "./error-text.js";
import { aroundWhatOpens } from "./public-link.js";
import { withoutKeysInParameters } from "./public-native.js";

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
