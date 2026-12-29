/**
 * address-login.ts: a user name or a password inside an address, as in `https://me:password@a.example`. `URL` reads the
 * address as a browser does and says whether it has one, so an e-mail address in a sign-in link isn't taken for a login.
 */
import type { JsonValue } from "./agjson.js";

export const REMOVED = "[removed]";
/** How deep one address may stand in another, and how often it may be escaped. */
const DEPTH = 5;
const ESCAPED_COLON = /%(?:25)*3A/i;
const ESCAPED_BLANK = /%(?:0[9AD]|20)/i;
const decoded = (text: string): string => text.replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));

/** What follows a scheme. A browser reads `https:\\a.example` and `https:/\a.example` too, and after a scheme of its own any
 *  number of them, also none. */
const BEGIN = /:[\\/]{2}|(?<=(?:^|[^a-z0-9+.-])(?:https?|wss?|ftp)):(?=[\\/]?[^\s\\/])/i;
/** From where an address begins in a word, escaped or not. `undefined`: none does. */
function addressIn(word: string): string | undefined {
  let plain = word;
  for (let n = 0; n < DEPTH && !BEGIN.test(plain) && ESCAPED_COLON.test(plain); n++) plain = decoded(plain);
  const at = plain.search(BEGIN);
  // Nobody escapes an address more often for a good reason. As an address, this one has a login.
  if (at === -1) return ESCAPED_COLON.test(plain) && /%(?:25)*40/.test(plain) ? "x://x@x" : undefined;
  const scheme = /[a-z][a-z0-9+.-]*$/i.exec(plain.slice(Math.max(0, at - 40), at))?.[0];
  return scheme === undefined ? undefined : plain.slice(at - scheme.length);
}
/** Without one, escaped or not, a text holds no login. */
const hasAt = (text: string): boolean => text.includes("@") || /%(?:25)*40/.test(text);
/** One without a scheme is read as a part of some page. */
const read = (address: string): URL | undefined => (URL.canParse(address) ? new URL(address) : URL.canParse(address, "https://page.invalid") ? new URL(address, "https://page.invalid") : undefined);

/** The names and values of a query, decoded. `URLSearchParams` takes a time that grows with the square of their number when many
 *  names are escaped and have no value, on some versions of Node: on 24.24.0, but not on 22.24.0. */
const parametersOf = (query: string): string[] =>
  query.slice(1).split("&").flatMap((one) => {
    const at = one.indexOf("=");
    return at === -1 ? [one] : [one.slice(0, at), one.slice(at + 1)];
  }).filter((one) => one !== "").map((one) => decoded(one.replaceAll("+", " ")));

/** Whether an address has a user name or a password in it, or another address inside it has. Each value of the query is read by
 *  itself, so that an e-mail address in the next value is no login. `noText`: a blank in a value can also stand inside of an
 *  address, and not only after one. */
export function hasLogin(address: string, inside = DEPTH, noText = false): boolean {
  const url = read(address);
  if (url === undefined) return address.includes("@"); // no browser opens it: a password with a "/" in it, for example
  // Inside another address, "https://a.example|me@b.example" is a list.
  if (url.password !== "" || (url.username !== "" && !(inside < DEPTH && url.username.includes("%7C")))) return true;
  // Nobody nests an address this deep for a good reason either: what still holds one, and an `@`, counts as a login.
  if (inside === 0) return hasAt(address) && addressIn(address.slice(address.search(BEGIN) + 1)) !== undefined;
  return [...parametersOf(url.search), ...parametersOf(url.hash), url.pathname].some((value) => valueHasLogin(value, inside - 1, noText));
}
/** The same for what stands in an address, decoded: another address, or a text with some. */
function valueHasLogin(value: string, inside: number, noText: boolean): boolean {
  if (URL.canParse(value)) return hasLogin(value, inside, noText);
  const words = value.split(/[\s"'<>]+/);
  if (noText) words.push((ESCAPED_BLANK.test(value) ? decoded(value) : value).replace(/\s+/g, ""));
  return words.some((word) => wordsHaveLogin(word.split(/[&|;,]+/), inside, noText));
}
/** `words`: the parts of one word, cut where a list goes on. */
function wordsHaveLogin(words: readonly string[], inside: number, noText = false): boolean {
  const lastAt = words.reduce((last, word, i) => (hasAt(word) ? i : last), -1);
  return words.some((word, i) => {
    if (i > lastAt) return false;
    const isPart = inside === DEPTH && (/^[\\/]{2}/.test(word) || (/^[/?]/.test(word) && (BEGIN.test(word) || ESCAPED_COLON.test(word))));
    const address = isPart ? word : addressIn(word);
    // One that no browser opens was cut in the middle of a password, if an `@` follows.
    return address !== undefined && (hasLogin(address, inside, noText) || (i < lastAt && read(address) === undefined));
  });
}

/** Where another address begins in a word: `(https://a.example),https://b.example`. */
const SEAM = /(?<![(),;|])([(),;|]+)(?=[a-z][a-z0-9+.-]*:[\\/]{2})/i;

/** What can follow an address whose login a blank has cut in the user name, before the colon or before the `@`: `e:secret@…`,
 *  `:secret@…`, `@a.example`. */
const REST_OF_A_LOGIN = /^(?:(?!mailto:)[^\s:@/]*:[^\s@/]*@|@[^\s@/]*\.)/i;
/** Whether `rest` goes on with the login of an address that could end at a user. After `https://me:` it can be a password alone. */
const goesOn = (address: string, rest: string): boolean => COULD_BE_A_USER.test(address) && (REST_OF_A_LOGIN.test(rest) || (address.endsWith(":") && /^[^\s@/]+@/.test(rest)));
/** `https://m`, `http://localhost:80`: nothing says yet whether this is a host or a user. */
const COULD_BE_A_USER = /^[^.]*:[\\/]{2}[^.\\/?#]*$/;
/** So many blanks a password may have in the middle of a text. */
const BLANKS = 3;

/**
 * The text with `[removed]` for each address whose login has blanks or line breaks in it. A browser overlooks a line break
 * there and escapes a blank, and `URL` says whether it reads a login.
 *
 * In a text a blank mostly ends an address, so what reads as an ordinary text stays whole:
 * - `https://a.example: me@b.example` and `https://a.example : me@b.example`, an address and then somebody to write to
 * - `http://localhost:8080 me@b.example`, the same after a port
 * - `https://a.example,https://b.example me@c.example`, a list of addresses
 * - `https:/ /a.example`, which nobody can tell from two words
 *
 * More than {@link BLANKS} words after an address nothing belongs to it, as in a template with a mail address later in its sentence.
 *
 * The same holds for an address inside of another one. A member that holds an address and nothing else has no such doubt:
 * {@link addressWithoutLogin}.
 */
function withoutBrokenLogins(text: string): string {
  const parts = text.split(/(\s+)/); // a word, what separates it from the next one, and so on
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const word = parts[i]!;
    const broken = brokenAt(parts, i);
    out.push(broken?.instead ?? word, parts[(broken?.end ?? i) + 1] ?? "");
    i = broken?.end ?? i;
  }
  return out.join("");
}
/** Whether such an address begins in the word at `i`: the word up to it with the mark, and the place of its last word. */
function brokenAt(parts: readonly string[], i: number): { instead: string; end: number } | undefined {
  const word = parts[i]!;
  const at = word.search(BEGIN);
  if (at === -1 || i + 2 >= parts.length || hasAt(word)) return undefined;
  const scheme = /[a-z][a-z0-9+.-]*$/i.exec(word.slice(Math.max(0, at - 40), at))?.[0];
  if (scheme === undefined) return undefined;
  const address = word.slice(at - scheme.length);
  let end: number | undefined;
  if (!URL.canParse(address)) end = Array.from({ length: BLANKS }, (_, n) => i + 2 * (n + 1)).find((n) => parts[n]?.includes("@"));
  else if (goesOn(address, parts[i + 2]!)) end = i + 2;
  if (end === undefined) return undefined;
  const whole = address + parts.slice(i + 1, end + 1).join("");
  if (!URL.canParse(whole)) return undefined;
  const { username, password } = new URL(whole);
  return username === "" && password === "" ? undefined : { instead: word.slice(0, at - scheme.length) + REMOVED, end };
}

/**
 * The address, or `[removed]` if it or an address inside it has a user name or a password. For a member that holds an address
 * and nothing else, as `authorizationUrl` does. It's stricter there than {@link withoutLogins}: no blank or line break begins a
 * text, so a login that has one is found too. What no browser opens is read as a text.
 * So an address with a text in one of its values that names an address and then an e-mail address comes out as `[removed]`.
 *
 * @beta
 */
export const addressWithoutLogin = (address: string): string => (hasAt(address) && URL.canParse(address) && hasLogin(address, DEPTH, true) ? REMOVED : withoutLogin(address));

/** Whether the blanks and line breaks in a text that `URL` reads as one address stand in its login. If not, it's a text that begins
 *  with an address: `https://a.example ask me@b.example`. */
function isOneAddress(text: string): boolean {
  const end = text.search(/[^\S\t]/);
  if (end === -1) return true;
  const first = text.slice(0, end);
  // `https://me:sec` opens nowhere, so what follows belongs to it. `https://m` does, but `e:secret@…` after it is no mail address.
  return !URL.canParse(first) || goesOn(first, text.slice(end).trimStart());
}

/** The same for a part of a word in a text. An address in it can be escaped, as in `b=1&r=https%3A%2F%2Fme%3Asecret%40a.example`,
 *  what a blank has cut from its address: each value is read by itself, like that of a query. */
function partHasLogin(part: string): boolean {
  if (!hasAt(part)) return false;
  if ((BEGIN.test(part) || /^[\\/?]/.test(part)) && wordsHaveLogin([part], DEPTH)) return true;
  return ESCAPED_COLON.test(part) && parametersOf(`?${part}`).some((value) => valueHasLogin(value, DEPTH - 1, false) || value.split(/[&|;,]+/).some(isBrokenLogin));
}
/** Whether an address with a blank in its login stands in a value. `see https://a.example or mail me@b.example` is a text. */
function isBrokenLogin(words: string): boolean {
  const address = addressIn(words);
  return address !== undefined && isOneAddress(address) && hasLogin(address, DEPTH - 1);
}

/** The text with `[removed]` for each address in it that has a login. */
export function withoutLogin(text: string): string {
  if (!text.includes("@") && !text.includes("%")) return text;
  // `URL` overlooks a tab or a line break in the middle of an address, and escapes a blank.
  if (/^\s*[a-z][a-z0-9+.-]*:/i.test(text) && URL.canParse(text)) {
    const { username, password } = new URL(text);
    if ((username !== "" || password !== "") && isOneAddress(text.trim())) return REMOVED;
  }
  return withoutBrokenLogins(text).replace(/[^\s"'<>]+/g, (word) => word.split(SEAM).map((part) => (partHasLogin(part) ? REMOVED : part)).join(""));
}

/**
 * A copy of any value in which `[removed]` stands for each address with a user name or a password in it, at any depth and in
 * the names of members too. Every other address stays as it is, a sign-in link with an e-mail address in it for example. Two names
 * of one object that become the same are numbered.
 *
 * An address that stands more than five deep in others is not read any further: with an `@` in it, it counts as one with a
 * login.
 *
 * For what a framework says of a sign-in, or of anything else with addresses in it, when it goes to a client. A
 * question goes through {@link publicAsk}, which does this too.
 *
 * @beta
 */
export const withoutLogins = (value: JsonValue): JsonValue => changeTexts(value, withoutLogin, withoutLogin);

/** A copy with every text and every name changed. A member whose name is in `stays` keeps its value; so do such members of the
 *  entries, if it is a list. */
export function changeTexts(value: JsonValue, text: (v: string) => string, name: (v: string) => string, stays?: ReadonlySet<string>): JsonValue {
  const walk = (v: JsonValue, kept?: ReadonlySet<string>): JsonValue => {
    if (typeof v === "string") return text(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, kept));
    if (typeof v !== "object" || v === null) return v;
    const out = new Map<string, JsonValue>();
    const last = new Map<string, number>();
    for (const [k, x] of Object.entries(v)) {
      const changed = name(k);
      let free = changed;
      for (let n = last.get(changed) ?? 1; changed !== k && (out.has(free) || Object.hasOwn(v, free)); last.set(changed, n)) free = `${changed} ${++n}`;
      out.set(free, kept?.has(k) ? x : walk(x));
    }
    return Object.fromEntries(out);
  };
  return walk(value, stays);
}
