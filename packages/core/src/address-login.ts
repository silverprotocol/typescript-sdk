/**
 * address-login.ts: a user name or a password inside an address, as in `https://me:password@a.example`. `URL` reads the
 * address as a browser does and says whether it has one, so an e-mail address in a sign-in link isn't taken for a login.
 * Internal here. The 1.0 line has the same file, and exports some of it; keep the two alike.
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

/** A name or a value of a query. `of`: the name that the value belongs to. */
type Parameter = { text: string; of?: string };
/** The names and values of a query, decoded. `URLSearchParams` takes a time that grows with the square of their number when many
 *  names are escaped and have no value, on some versions of Node: on 24.24.0, but not on 22.24.0. */
const parametersOf = (query: string): Parameter[] =>
  query.slice(1).split("&").flatMap((one): Parameter[] => {
    const at = one.indexOf("=");
    const name = decoded((at === -1 ? one : one.slice(0, at)).replaceAll("+", " "));
    return at === -1 ? [{ text: name }] : [{ text: name }, { text: decoded(one.slice(at + 1).replaceAll("+", " ")), of: name }];
  }).filter(({ text }) => text !== "");

/** `//name:password@a.example` in a value of a query, escaped or not: a page takes it for an address with its own scheme. */
function isLoginWithoutScheme(value: string, inside: number, noText: NoText): boolean {
  let plain = value;
  for (let n = 0; n < DEPTH && /^%(?:25)*(?:2F|5C)/i.test(plain); n++) plain = decoded(plain);
  return /^[\\/]{2}[^\\/]/.test(plain) && plain.includes("@") && hasLogin(plain, inside, noText);
}
/** Words that say what a mail address after them is for: `user:me@a.example`, `acct:me@a.example`. */
const BEFORE_A_MAIL_ADDRESS = /^(?:user|group|domain|(?:deleted:)?serviceaccount|principal(?:set)?|mailto|e-?mail|mail|acct|account|sips?|xmpp|im|smtp|upn|to|cc|bcc|from|reply-to|sender|owner|member)$/i;
/** How an address is read. `false`: it can be a text with an address in it. `true`: it is an address and nothing else. `"sign-in"`: it is
 *  also the link that a person opens to sign in, so it can carry something of the app's own. */
type NoText = boolean | "sign-in";
/** What a sign-in link carries for the app itself, as a hint at a person or as the name of a service, by the standards for signing
 *  in. An app can put an id and a mail address there: `state=chat-1:me@a.example`. */
const OF_THE_APP = /^(?:state|relaystate|nonce|login_hint|acr_values|audience|resource)$/i;
/** The whole of a value: one `@`, and a domain after it. A number at the end, a port or a path belongs to a server. */
const IS_A_MAIL_ADDRESS = /^[^\s@/?#]+@(?:[\w-]+\.)+[a-z][\w-]+$/i;
/** `name:password@a.example`, the whole of a value. A text can say the same with another meaning, so only a member that holds
 *  one address and nothing else is read for it. */
function isBareLogin({ text, of }: Parameter, noText: NoText): boolean {
  let plain = text;
  for (let n = 0; n < DEPTH && !plain.includes("@") && ESCAPED_COLON.test(plain); n++) plain = decoded(plain);
  if (noText === "sign-in" && of !== undefined && OF_THE_APP.test(of) && IS_A_MAIL_ADDRESS.test(plain)) return false;
  const name = /^(?!\d{1,2}:\d{2}@)([^\s:/?#@]{1,200}):[^\s@/]{1,400}@[\w.-]{1,250}(?::\d{1,5})?(?:[/?#]|$)/.exec(plain)?.[1]; // not a time and a place, `12:30@hall`
  return name !== undefined && !BEFORE_A_MAIL_ADDRESS.test(name);
}

/** Whether an address has a user name or a password in it, or another address inside it has. Each value of the query is read by
 *  itself, so that an e-mail address in the next value is no login. `noText`: a blank in a value can also stand inside of an
 *  address, and not only after one. */
export function hasLogin(address: string, inside = DEPTH, noText: NoText = false): boolean {
  const url = read(address);
  if (url === undefined) return address.includes("@"); // no browser opens it: a password with a "/" in it, for example
  // Inside another address, "https://a.example|me@b.example" is a list.
  if (url.password !== "" || (url.username !== "" && !(inside < DEPTH && url.username.includes("%7C")))) return true;
  // Nobody nests an address this deep for a good reason either: what still holds one, and an `@`, counts as a login.
  if (inside === 0) return hasAt(address) && addressIn(address.slice(address.search(BEGIN) + 1)) !== undefined;
  const parameters = [...parametersOf(url.search), ...parametersOf(url.hash)];
  if (parameters.some((one) => isLoginWithoutScheme(one.text, inside - 1, noText) || (noText && isBareLogin(one, noText)))) return true;
  // In a path two slashes are often one too many, so only a name and a password after them count.
  const afterSlashes = /^(?:[\\/]|%(?:25)*(?:2F|5C)){2,}([^\\/@%]*(?::|%(?:25)*3A).*)$/is.exec(url.pathname)?.[1];
  if (afterSlashes !== undefined && isLoginWithoutScheme(`//${ESCAPED_COLON.test(afterSlashes) && !afterSlashes.includes("@") ? decoded(afterSlashes) : afterSlashes}`, inside - 1, noText)) return true;
  return [...parameters.map(({ text }) => text), url.pathname].some((value) => valueHasLogin(value, inside - 1, noText));
}
/** The same for what stands in an address, decoded: another address, or a text with some. */
function valueHasLogin(value: string, inside: number, noText: NoText): boolean {
  if (URL.canParse(value)) return hasLogin(value, inside, noText);
  const words = value.split(/[\s"'<>]+/);
  if (noText) words.push((ESCAPED_BLANK.test(value) ? decoded(value) : value).replace(/\s+/g, ""));
  return words.some((word) => wordsHaveLogin(word.split(/[&|;,]+/), inside, noText));
}
/** `words`: the parts of one word, cut where a list goes on. */
function wordsHaveLogin(words: readonly string[], inside: number, noText: NoText = false): boolean {
  const lastAt = words.reduce((last, word, i) => (hasAt(word) ? i : last), -1);
  return words.some((word, i) => {
    if (i > lastAt) return false;
    const value = inside < DEPTH ? word.slice(/^[^=\\/@]*=(?=[\\/]{2}|%)/.exec(word)?.[0].length ?? 0) : word;
    if (inside < DEPTH && isLoginWithoutScheme(value, inside, noText)) return true;
    const isPart = inside === DEPTH && (/^[\\/]{2}/.test(word) || (/^[/?]/.test(word) && (BEGIN.test(word) || ESCAPED_COLON.test(word))));
    const address = isPart || /^[\\/]{2}/.test(value) ? value : addressIn(word);
    // One that no browser opens was cut in the middle of a password, if an `@` follows.
    return address !== undefined && (hasLogin(address, inside, noText) || (i < lastAt && (read(address) === undefined || (isOneName(address) && NAME_GOES_ON.test(words[i + 1]!)))));
  });
}

/** Whether an address is nothing but one word after its scheme, which can be a user as well as a host. */
function isOneName(address: string): boolean {
  const url = read(address);
  return url !== undefined && /^[^.[]+$/.test(url.hostname) && url.hostname !== "localhost" && url.port === "" && /^[\\/]?$/.test(url.pathname + url.search + url.hash);
}
/** What follows a user name that has a sign of a list in it: `x=1:secret@a.example` after `https://me;`. */
const NAME_GOES_ON = /^[^\s:/@]*:[^\s/@]*(?:@|%(?:25)*40)/;

/** Where another address begins in a word: `(https://a.example),https://b.example`. */
const SEAM = /(?<![(),;|])([(),;|]+)(?=[a-z][a-z0-9+.-]*:[\\/]{2})/i;

/** What can follow an address whose login a blank has cut in the user name, before the colon or before the `@`: `e:secret@…`,
 *  `:secret@…`, `@a.example`. */
const REST_OF_A_LOGIN = /^(?:(?!mailto:)[^\s:@/]*:[^\s@/]*@|@[^\s@/]*\.)/i;
/** Whether `rest` goes on with the login of an address that could end at a user. After `https://me:` it can be a password alone. */
const goesOn = (address: string, rest: string): boolean => COULD_BE_A_USER.test(address) && (REST_OF_A_LOGIN.test(rest) || (address.endsWith(":") && /^[^\s@/]+@/.test(rest)));
/** `https://m`, `http://db:80`: nothing says yet whether this is a host or a user. */
const COULD_BE_A_USER = /^[^.]*:[\\/]{2}(?!localhost(?::|$)|\[)[^.\\/?#]*$/i;
/** `http://localhost:80:`, a host with its port and then the colon of a sentence, or `:line:column` of a file. */
const HOST_AND_COLON = /^[^:]*:[\\/]{2}(?:localhost|\[[0-9a-f:.]+\]|[\w-]+(?:\.[\w-]+)+)(?=:)(?::\d{1,5}){0,3}:?$/i;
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
function withoutBrokenLogins(text: string, stays: Stays): string {
  const parts = text.split(/(\s+)/); // a word, what separates it from the next one, and so on
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const word = parts[i]!;
    const broken = brokenAt(parts, i);
    if (broken === undefined) out.push(word, parts[i + 1] ?? "");
    else {
      // What follows the address can hold the next one.
      const last = parts[broken.end]!;
      out.push(broken.instead, broken.tail === "" ? stays(parts.slice(broken.end, broken.end + 5).join(""), 0, last.length) : "");
      parts[broken.end] = broken.tail;
      i = broken.end - 2;
    }
  }
  return out.join("");
}
const EACH_BEGIN = new RegExp(BEGIN.source, "gi");
/** Where a value ends in JSON, in HTML or in quotes, also when the quote is escaped. */
function endOfValue(text: string): number {
  let end = text.search(/["'<>]/);
  while (end > 0 && text[end - 1] === "\\") end--;
  return end;
}
/** Whether such an address begins in the word at `i`: the word up to it with the mark, and the place of its last word. A blank can
 *  only cut the last address of a word. */
function brokenAt(parts: readonly string[], i: number): { instead: string; end: number; tail: string } | undefined {
  const word = parts[i]!;
  if (i + 2 >= parts.length) return undefined;
  const at = [...word.matchAll(EACH_BEGIN)].at(-1)?.index;
  if (at === undefined) return undefined;
  const scheme = /[a-z][a-z0-9+.-]*$/i.exec(word.slice(Math.max(0, at - 40), at))?.[0];
  if (scheme === undefined) return undefined;
  const address = word.slice(at - scheme.length);
  if (hasAt(address) || endOfValue(address) !== -1) return undefined;
  let end: number | undefined;
  if (HOST_AND_COLON.test(address)) return undefined;
  if (!URL.canParse(address)) end = Array.from({ length: BLANKS }, (_, n) => i + 2 * (n + 1)).find((n) => parts[n]?.includes("@"));
  else if (goesOn(address, parts[i + 2]!)) end = i + 2;
  if (end === undefined) return undefined;
  const last = parts[end]!;
  const quote = endOfValue(last.slice(last.indexOf("@")));
  const tail = quote === -1 ? "" : last.slice(last.indexOf("@") + quote);
  const whole = address + parts.slice(i + 1, end).join("") + last.slice(0, last.length - tail.length);
  if (!URL.canParse(whole)) return undefined;
  const { username, password } = new URL(whole);
  return username === "" && password === "" ? undefined : { instead: word.slice(0, at - scheme.length) + REMOVED, end, tail };
}

/**
 * The address, or `[removed]` if it or an address inside it has a user name or a password. For a member that holds an address
 * and nothing else, as `authorizationUrl` does. It's stricter there than {@link withoutLogins}: no blank or line break begins a
 * text, so a login that has one is found too. What no browser opens is read as a text.
 * So an address with a text in one of its values that names an address and then an e-mail address comes out as `[removed]`.
 *
 * `signIn`: the address is the link that a person opens to sign in. An id with a mail address stays there in the parameters that
 * the standards for signing in keep for the app, for a person or for a service, such as `state`.
 */
export const addressWithoutLogin = (address: string, { signIn = false }: { signIn?: boolean } = {}): string => (hasAt(address) && URL.canParse(address) && hasLogin(address, DEPTH, signIn ? "sign-in" : true) ? REMOVED : withoutLogin(address));

/** Whether the blanks and line breaks in a text that `URL` reads as one address stand in its login. If not, it's a text that begins
 *  with an address: `https://a.example ask me@b.example`. */
function isOneAddress(text: string): boolean {
  const end = text.search(/[^\S\t]/);
  if (end === -1) return true;
  const first = text.slice(0, end);
  // `https://me:sec` opens nowhere, so what follows belongs to it. `https://m` does, but `e:secret@…` after it is no mail address.
  return !HOST_AND_COLON.test(first) && (!URL.canParse(first) || goesOn(first, text.slice(end).trimStart()));
}

/** The same for a part of a word in a text. An address in it can be escaped, as in `b=1&r=https%3A%2F%2Fme%3Asecret%40a.example`,
 *  what a blank has cut from its address: each value is read by itself, like that of a query. */
function partHasLogin(part: string): boolean {
  if (!hasAt(part)) return false;
  if ((BEGIN.test(part) || /^[\\/?]/.test(part)) && wordsHaveLogin([part], DEPTH)) return true;
  return ESCAPED_COLON.test(part) && parametersOf(`?${part}`).some(({ text }) => valueHasLogin(text, DEPTH - 1, false) || text.split(/[&|;,]+/).some(isBrokenLogin));
}
/** Whether an address with a blank in its login stands in a value. `see https://a.example or mail me@b.example` is a text. */
function isBrokenLogin(words: string): boolean {
  const address = addressIn(words);
  return address !== undefined && isOneAddress(address) && hasLogin(address, DEPTH - 1);
}

/** What stays of the end of something that goes: `text` from `begin` to `end`. */
type Stays = (text: string, begin: number, end: number) => string;
/** The text with `[removed]` for each address in it that has a login. */
export function withoutLogin(text: string, stays: Stays = () => ""): string {
  if (!text.includes("@") && !text.includes("%")) return text;
  // `URL` overlooks a tab or a line break in the middle of an address, and escapes a blank.
  if (/^\s*[a-z][a-z0-9+.-]*:/i.test(text) && URL.canParse(text)) {
    const { username, password } = new URL(text);
    if ((username !== "" || password !== "") && isOneAddress(text.trim())) return REMOVED;
  }
  const whole = withoutBrokenLogins(text, stays);
  return whole.replace(/[^\s"'<>]+/g, (word, begin: number) => {
    // The backslashes at its end belong to the quote after it: a JSON text in another one stays readable.
    let end = word.length;
    while (word[end - 1] === "\\") end--;
    const parts = word.slice(0, end).split(SEAM);
    const read = parts.map((part) => (partHasLogin(part) ? REMOVED : part));
    const isLastGone = read.at(-1) !== parts.at(-1);
    return read.join("") + (isLastGone ? stays(whole, begin + end - parts.at(-1)!.length, begin + end) : "") + word.slice(end);
  });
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
 */
export const withoutLogins = (value: JsonValue): JsonValue => changeTexts(value, (v) => withoutLogin(v), (v) => withoutLogin(v));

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
