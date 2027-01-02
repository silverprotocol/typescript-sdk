/**
 * public-native.ts: a native event or part that a package carries whole because
 * it can't read it. Nothing says what is in it, so what its own names say is all
 * there is to go by.
 */
import type { JsonValue } from "./agjson.js";
import { IN_NAMES, publicErrorCode, publicErrorObject, publicErrorText, untilNothingGoes, withoutKeys, withoutKeysInAddress, withoutSchemes, withoutUserinfo } from "./error-text.js";
import { failureOf, REQUEST_FAILED, RESULT_UNKNOWN, TOOL_FAILED } from "./failure.js";
import { isLink } from "./public-link.js";
import { toJsonValueSafe } from "./wire.js";

type Members = { readonly [k: string]: JsonValue };
const isObject = (v: unknown): v is Members => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(isText);
const plain = (name: string): string => name.toLowerCase().replace(/[-_]/g, "");

/** Any name with "error" in it, `err`, `failure_reason`, `exception`. */
const NAMES_AN_ERROR = /error|^err(?:s|message|msg|text)?$|^failures?$|^fail(?:ure|ed)?(?:message|msg|text|reason|description|details?|info|cause)s?$|^exceptions?(?:message|text|details?)?$/;
/** The names among them that hold the error itself or its words. Any other can hold a word that is no secret:
 *  `error_code`, `error_type`, `onError`. */
const SAYS_AN_ERROR = /^(?!on|is|has|no).*(?:errors?|err|exceptions?|failures?|message|msg|text|reason|description|details?|info|cause)$/;
/** Members that are a failure's words when the object they stand in says that it failed. */
const WORDS_OF_A_FAILURE = /^(?:status)?(?:message|details?|reason|description|text)$/;
/** Also at the end of a longer word: "response.failed". */
const FAILED = /(?:^|[._-])(?:failed|failure|error|errored)$/i;
/** Below these, a member's name is the name of a property that a schema defines. */
const SCHEMAS: ReadonlySet<string> = new Set(["parameters", "inputschema", "outputschema", "jsonschema", "properties"]);
/** Members that hold a credential wherever they stand, also at the end of a longer name: `OPENAI_API_KEY`,
 *  `openaiApiKey`. `token` or `key` alone can be a word of a text. */
const CREDENTIALS: ReadonlySet<string> = new Set([
  "authorization", "proxyauthorization", "apikey", "xapikey", "xgoogapikey", "accesstoken", "refreshtoken", "idtoken", "authtoken", "xauthtoken", "bearertoken",
  "sessiontoken", "csrftoken", "xsrftoken", "invitetoken", "resettoken", "xamzsecuritytoken", "clientsecret", "secretkey", "secretaccesskey", "awssecretaccesskey", "privatekey", "subscriptionkey", "accountkey", "password", "passwd", "passphrase", "cookie", "setcookie",
]);
function isCredential(name: JsonValue | undefined): boolean {
  if (!isText(name) || name.length > 200) return false;
  if (CREDENTIALS.has(plain(name))) return true;
  const words = name.replace(/([a-z0-9])(?=[A-Z])/g, "$1_").toLowerCase().split(/[-_.]+/);
  return words.some((_, i) => i > 0 && CREDENTIALS.has(words.slice(i).join("")));
}
/** Ordinary words too, so only what no person writes counts under them. */
const CAN_NAME_ONE: ReadonlySet<string> = new Set(["token", "secret", "auth", "credential", "credentials", "bearer"]);
const isMadeSecret = (name: string, v: JsonValue): boolean => CAN_NAME_ONE.has(name) && isText(v) && /^(?=.*\d)[\w.~+/=-]{24,}$/.test(v);
/** `pwd` is a password, and also what a shell calls the current folder. A folder begins like a full path; so can a password, but
 *  hardly any does. */
const isPassword = (name: string, v: JsonValue): boolean => name === "pwd" && holds(v) && !(isText(v) && /^(?:[/~]|[a-z]:[\\/]|\\\\)/i.test(v));
/** Whatever it holds, but for a setting that is on, off or not there. */
const holds = (v: JsonValue): boolean => v !== null && typeof v !== "boolean";

/** What follows `encrypted_` in a name: a token or a password there is read by the same rules as without it. */
const withoutEncrypted = (name: string): string => name.replace(/^encrypted(?=.)/, "");

const REMOVED = "[removed]";
/** Nothing but a key of a known form. A signature can hold such a run of letters by chance, but is longer: above 300
 *  characters a value is a signature, whatever it begins with. Signs that fill up base64 make a key no sealed text. */
const isKey = (v: string): boolean => v.length <= 300 && withoutKeys(v.replace(/=+$/, "")) === REMOVED;
/** `encrypted_stdout`, `encryptedIndex`: providers seal new members under new names. */
const SAYS_SEALED = /^encrypted[_A-Z]/;
/** An encrypted password or token is still one. */
const OF_A_LOGIN = /(?:password|passwd|passphrase|pwd|auth|bearer|secret|token|credential|cookie|authorization|api_?key|(?:private|secret|access)_?key|^encrypted_?key)s?$/i;
const SEALED_NAMES = /^(?:thought|text|thinking)?signature$|^encryptedcontent$|^redacted(?:thinking|content|data)$/;
/**
 * Whether a member holds what a provider signed or sealed and needs back byte for byte. Its name has to say so, for
 * example `signature`, `thoughtSignature`, or any that begins with `encrypted_` and doesn't end like a login's (`encrypted_token`), and the value has to look like it: one run of
 * letters, digits and `_ + / -` with at most two `=` at its end, and not just a key of a known form. For a package that cleans a value itself, as
 * the result of a failed call.
 *
 * @beta
 */
export const isSealed = (member: string, value: unknown): value is string =>
  isText(value) && !isKey(value) && isRun(value) && (SEALED_NAMES.test(plain(member)) || (SAYS_SEALED.test(member) && !isCredential(member) && !OF_A_LOGIN.test(member)));
/** One run of letters, digits and `_ + / -`, with at most two `=` at its end. */
function isRun(v: string): boolean {
  let end = v.length;
  while (end > 0 && v.length - end < 2 && v[end - 1] === "=") end--;
  return end > 0 && !/[^\w+/-]/.test(v.slice(0, end));
}
/** Asked for a sign that is none of them: a pattern for the whole of a large file fails, as it keeps each sign in mind. */
const isBase64 = (v: string, least: number): boolean => v.length >= least && !/[^A-Za-z0-9+/=\r\n]/.test(v);
/** The same for the bytes of a file. */
const isBytes = (name: string, v: JsonValue): boolean => isText(v) && !isKey(v) && /^(?:data|blob|bytes)$/.test(name) && isBase64(v, 64);
/** What a tool or a call of one has beside its name: such a name is not an error's. */
const OF_A_TOOL: ReadonlySet<string> = new Set([...SCHEMAS, "args", "arguments", "input", "callid", "toolcallid"]);

/** A member that holds an address and nothing else. */
export const NAMES_AN_ADDRESS = /(?:^|[_-])(?:url|uri|href|link)$|(?:Url|URL|Uri|URI|Href|Link)$/;
const ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Bytes. A `data:` address without base64 is a text, and so is one that says base64 and holds something else. */
function isOneFile(v: string): boolean {
  if (isBase64(v, 400)) return true;
  const begin = v.indexOf(",") + 1;
  const [head, bytes] = [v.slice(0, begin), v.slice(begin)];
  return (/^data:(?!text\/)[^,\s]{0,200};base64,$/.test(head) && !/[^\w+/=%\r\n-]/.test(bytes)) || (/^data:[^,\s]{0,200};base64,$/.test(head) && !/[^A-Za-z0-9+/=%\r\n]/.test(bytes));
}

/**
 * For the bytes of a file, written as base64: the value as it came. `undefined`: it is a text, which then has to be read as one. A value of
 * fewer than 400 letters is a file only if `isFile` says so, for example since it stands in a member `data` or `blob`, and then from 64 letters
 * on. One that begins with a known key, or has one at the beginning of a line, is read as a text.
 *
 * {@link publicNative} does it itself. For a package that goes through such data in its own way, before it reads a text.
 *
 * @beta
 */
export function publicFile(value: string, isFile = false): string | undefined {
  return isBase64(value, isFile ? 64 : 400) || (value.length >= 400 && /[-_]/.test(value)) ? (holdsAFile(value) ? value : undefined) : undefined;
}
/** Whether the bytes are those of a file, and no known key stands at their beginning or at the beginning of a line. With `-` or `_` only one
 *  unbroken run is a file, and without `+` and `/`: in lines it can be a list of names, and nothing writes base64 with all four. */
function holdsAFile(bytes: string): boolean {
  const isInLinks = /[-_]/.test(bytes);
  const plain = isInLinks ? bytes.replaceAll("-", "+").replaceAll("_", "/") : bytes;
  if (!isBase64(plain, 64) || (isInLinks && /[+/\r\n]/.test(bytes))) return false;
  try {
    atob(plain);
  } catch {
    return false; // no base64 after all
  }
  const begins = bytes.split(/[\r\n]+/).map((line) => line.slice(0, LONGEST_BEGINNING)).join("\n");
  return !withoutKeys(begins).split("\n").some((line) => line.startsWith(REMOVED));
}
const LONGEST_BEGINNING = 300;

/**
 * A `data:` address in what a failed tool left, as it may go out. A text in it is read as {@link publicNative} reads it. What stands before
 * the comma is read like the text of a failure, and so is what stands behind it if that is no file after all. The bytes of a file stay,
 * also in the letters that base64 has in links. It gives the same for the same address, whatever was read before.
 *
 * Any other value is read as a text. `limit`: as for {@link publicNative}.
 *
 * @beta
 */
export function publicData(address: string, { limit }: { readonly limit?: ReadLimit } = {}): string {
  try {
    const all = publicNative(address, { carryErrorText: true, ...(limit !== undefined ? { limit } : {}) });
    if (typeof all !== "string") return REMOVED;
    const read = all;
    const begin = read.indexOf(",") + 1;
    const [head, bytes] = [read.slice(0, begin), read.slice(begin)];
    if (!/^\s*data:/i.test(head) || !/;base64,$/i.test(head)) return publicErrorText(read);
    const mark = head.length - ";base64,".length; // it says what the rest is, whatever goes before it
    return publicErrorText(head.slice(0, mark)) + head.slice(mark) + (holdsAFile(bytes) ? bytes : publicErrorText(bytes));
  } catch {
    return REMOVED;
  }
}

/** Parameters that sign a link, which goes out so that it can be opened. A `token` can sign one too, but it can as
 *  well sign a user in, and here nothing tells which. */
const SIGNS = /^(?:x-(?:amz|goog)-.*|sig|signature|policy|key-pair-id|awsaccesskeyid|googleaccessid)$/i;

/** A name that is nothing but the mark where a list goes on. With another word before it, as in `fb_page_token`, it can be
 *  a login. */
const MARK = /^(?:\$|%24)?(?:(?:next|prev|previous)[-_.]?)?(?:page|next|continuation|cursor|sync|skip|delta|pagination|start|resume|scroll)[-_.]?token$/i;
/** A `token` under a longer name, but for such a mark. */
const isToken = (name: string): boolean => /(?:^|[-_.a-z])token$/i.test(name) && !MARK.test(name);

/** Percent signs hide a key from every pattern, so an escaped text is read plain. It goes out escaped again if something
 *  was removed, and as it came if not. */
function unescaped(v: string, clean: (plain: string) => string): string {
  if (!/%[0-9a-f]{2}/i.test(v)) return clean(v);
  let plain: string;
  try {
    plain = decodeURIComponent(v);
  } catch {
    return clean(v);
  }
  const cleaned = clean(plain);
  return cleaned === plain ? v : encodeURIComponent(cleaned).replaceAll(encodeURIComponent(REMOVED), REMOVED);
}

/** A type with one of these in its name is a text, also when it stands there as base64: "application/ld+json",
 *  "application/x-yaml-config". It counts anywhere, so that a type which nobody has thought of is read. */
const TEXT_WORD = /json|xml|yaml|toml|sql|javascript|x-sh|urlencoded/i;
/** More of them, only as a whole word: they are short, or stand inside other words. */
const TEXT_NAME = /[/+.-](?:yml|graphql|ecmascript|typescript|csh|perl|python|ruby|httpd-php|tex|latex|rtf|postscript|pem-file|pgp-keys)$/i;
/** Files that are no text and have such a word in their name: those of Office and of older office programs, SQLite, archives and
 *  a few binary formats. A part inside an Office file is XML, and says so at its end. */
const BINARY = /(?:openxmlformats|\.sun\.xml|musicxml)(?!.*\+xml$)|sqlite|mssql-backup|wbxml|shockwave|ubjson|xml-crypt|titrax-sheet|[+-](?:zip|gzip)$/i;
const isTextType = (v: string): boolean => {
  const type = /^\s*data:([^,;]{0,300})[,;]/i.exec(v)?.[1]?.trim();
  if (type === undefined) return false;
  if (type === "" || /^(?:text|message|x-shader)\//i.test(type) || TEXT_NAME.test(type)) return true;
  return TEXT_WORD.test(type) && !BINARY.test(type);
};
/** The type of anything, so its content has to say whether it is a text: one has none of these signs. A coloured log has
 *  the sign for "escape". */
const ANY_TYPE = /^\s*data:(?:application|binary)\/octet-stream[;,]/i;
const NO_TEXT = /[\0-\x08\x0e-\x1a\x1c-\x1f\x7f]/;
/** So many characters are read in the `data:` addresses of one native, all together: reading them stops everything else, for
 *  up to a fifth of a second. A text beyond that is not passed on unread: it is left out. */
const MOST = 1_000_000;
export const isData = (v: string): boolean => /^\s*data:[^,]{0,300},/i.test(v);
/** A `data:` address that holds a text: its text without keys, in the form it came in. `left`: how many characters
 *  may still be read. */
function dataText(v: string, budget: ReadLimit): string {
  const head = /^\s*data:[^,]{0,300},/i.exec(v)![0];
  const body = v.slice(head.length);
  const isLong = v.length > budget.left;
  if (isLong && !ANY_TYPE.test(v)) return REMOVED;
  const read = (text: string): string => {
    budget.left -= v.length;
    return publicErrorText(text);
  };
  if (!/;base64,$/i.test(head)) return isLong ? REMOVED : head + unescaped(body, read);
  try {
    // Each byte as one character: a key has only signs of ASCII, and all other bytes go back as they came, whatever
    // encoding the text has.
    const bytes = atob(decodeURIComponent(body));
    if (ANY_TYPE.test(v) && NO_TEXT.test(bytes)) return v;
    if (isLong) return REMOVED;
    const cleaned = read(bytes);
    return cleaned === bytes ? v : head + btoa(cleaned);
  } catch {
    return isLong ? REMOVED : head + read(body); // it says base64 and holds something else
  }
}

/** A text that only begins like a `data:` address: a blank stands before its first comma, and no kind of file before that. What stands there
 *  has to be read, too. The parameters of an address cost nothing. */
const KIND_OF_FILE = /^data:\s*(?:[^\s/;,]+\/[^\s;,]+\s*)?[;,]/i;
function isHeadOfText(v: string): boolean {
  const head = v.slice(0, v.indexOf(",") + 1).trim();
  return !/;base64,$/i.test(head) && /\s/.test(head) && !KIND_OF_FILE.test(head) && publicErrorText(head) !== head;
}

/** A link without its user and password, a parameter named for a credential, or a key that says what it is. */
const address = (v: string): string => withoutKeysInParameters(withoutUserinfo(v));
/** The same without its first part, for an address whose login has been looked for. */
export const withoutKeysInParameters = (v: string): string =>
  v.split(/(?=[?&#;])/).map((part) => {
    if (part.length < 3) return part; // a sign and at most one more: no name with a value
    const [, sign, name, value] = /^([?&#;])([^=]*)=([\s\S]*)$/.exec(part) ?? [];
    if (name === undefined) return withoutKeysInAddress(part);
    if (SIGNS.test(name) && !/^sk-/.test(value!)) return part;
    return isCredential(name) || isToken(name) ? `${sign}${name}=${REMOVED}` : `${sign}${name}=${withoutKeysInAddress(value!)}`;
  }).join("");

/** What was an address can be a text once a key at its beginning is gone. */
const addressOrText = (v: string): string => (ADDRESS.test(v) ? address(v) : publicErrorText(v));

/**
 * How much of long texts may still be read in one event: see {@link readLimit}.
 *
 * @beta
 */
export interface ReadLimit {
  left: number;
}

/**
 * A new limit for one event. A package that cleans an event in several pieces gives the same one to each
 * {@link publicNative} for it, so that the pieces together cost no more than the whole. For the next event it makes a new
 * one.
 *
 * @beta
 */
export const readLimit = (): ReadLimit => ({ left: MOST });

/**
 * For the names of one object's members, as they may go to clients: some list their servers by an address, or their accounts by a key. A
 * known key, a login and what follows `Bearer` or `Basic` in a name go as they go from a value, and a name that is an address and nothing else is read like one. Every
 * other name stays. Two names that read alike get a number, so that no member takes the place of another: `[removed]`, `[removed] 2`.
 *
 * {@link publicNative} does it itself. For a package that goes through such data in its own way: call it once for each object, and then
 * the result once for each of its names, in their order. `failure`: the object is what a failed call left, so that an address is read by
 * {@link publicErrorText}, as its value is. Otherwise what signs a link stays.
 *
 * @beta
 */
export function publicNames(members: object, { failure = false }: { readonly failure?: boolean } = {}): (name: string) => string {
  const given = new Set<string>();
  const last = new Map<string, number>();
  const names = new Map<string, string>();
  const give = (name: string): string => {
    const had = names.get(name);
    if (had !== undefined) return had;
    const read = readName(name, failure);
    let free = read;
    if (read !== name) for (let n = last.get(read) ?? 1; given.has(free) || Object.hasOwn(members, free); last.set(read, n)) free = `${read} ${++n}`;
    if (read !== name) given.add(free);
    names.set(name, free);
    return free;
  };
  let isRead = false;
  return (name) => {
    // All of them in their order, so that a name has the same number whoever asks, and for whichever name first.
    if (!isRead) for (const one of Object.keys(members)) give(one);
    isRead = true;
    return give(name);
  };
}
/** No real name is so long, and reading a longer one would hold up all else. */
const LONGEST_NAME = 10_000;
function readName(name: string, failure: boolean): string {
  if (name.length > LONGEST_NAME) return REMOVED;
  try {
    if (isLink(name)) {
      const read = failure ? untilNothingGoes(name, publicErrorText) : publicNative(name, { carryErrorText: true });
      return typeof read === "string" ? read : REMOVED;
    }
    return untilNothingGoes(name, (one) => withoutSchemes(withoutKeys(withoutUserinfo(one))));
  } catch {
    return REMOVED;
  }
}

/**
 * For the values of one object that a failed tool left, as they may go to clients. One whose name says that it is a secret, such as
 * `password`, `api_key` or `token`, becomes `[removed]`, by the same names as in the text of a failure: {@link publicErrorText}. That holds
 * for a text and for a list of texts, and for a number only under the name of a password, but for 0 and 1. `pwd` is the folder that a
 * program works in, and stays. Every other value comes back as it is: read it then as you read any other. In a list no place has a name, so all of its values come back.
 *
 * For a package that goes through such data in its own way: call it once for each object or list, and then the result once for each
 * member, with its name as it came.
 *
 * @beta
 */
export function publicValues(members: object): (name: string | number, value: JsonValue) => JsonValue {
  const isList = Array.isArray(members);
  return (name, value) => {
    if (isList || typeof name !== "string" || name.toLowerCase() === "pwd" || value === "" || !(isText(value) || typeof value === "number" || isTexts(value))) return value;
    if (typeof value === "number" && (value === 0 || value === 1 || !NAMES_A_PASSWORD.test(name))) return value;
    try {
      return !saysSecret(name) ? value : isTexts(value) ? value.map(() => REMOVED) : REMOVED;
    } catch {
      return REMOVED;
    }
  };
}
const NAMES_A_PASSWORD = /(?:pass(?:word|wd|phrase)|pwd)$/i;
/** Asked of the reading of a text itself, so that there is one list of names. */
function saysSecret(name: string): boolean {
  const small = name.toLowerCase();
  if (!IN_NAMES.some((word) => small.includes(word))) return false;
  const asked = JSON.stringify({ [name]: "x" });
  const read = publicErrorText(asked);
  // Anything else than these two answers is a fault, and then the value goes.
  return read !== asked && !(read.startsWith("{") && read.endsWith('"x"}'));
}

/** What {@link publicNative} does with the errors it finds. */
export interface PublicNativeOptions {
  /** `true`: an error keeps its own words, with known forms of keys removed.
   *  `false`: a fixed text stands for them. */
  carryErrorText: boolean;
  /** The limit for the whole event, if this is only a piece of one. Without it, this call has a limit of its own. */
  limit?: ReadLimit;
  /** Members of an error that stay, whole, but for known forms of keys. */
  keepInErrors?: readonly string[];
  /** The package's own way to say an error, for one it has a text of its own for. Gets the error as JSON;
   *  `undefined`: as any other. What it returns goes out as it is. */
  ownError?: (error: JsonValue) => JsonValue | undefined;
}

/**
 * A native event or part as it may go out when a package carries it whole. For
 * what a package can't read, not for content it knows, like a tool's result.
 *
 * - An error in it, known by its name, its `type` or by being an `Error`, is
 *   reduced to its name and codes, with its message or a fixed text. One word
 *   stays only where its name (`error_code`) or the `code` beside it says that
 *   it is a code.
 * - A member named for a credential (`authorization`, `apiKey`, `password`, …)
 *   is left out, unless it is `null`, `true` or `false`, and in a list of names
 *   and values its value is.
 * - Every other text goes through `publicErrorText`. Of a text that is only an
 *   address, user, password, a parameter named like such a member and a key of
 *   a known form are removed, and so is a `token`. A signature stays. An
 *   escaped text in an address, and the text in a `data:` address, is read
 *   plain for that.
 * - A provider's signature or sealed text and the bytes of a file stay byte for
 *   byte.
 *
 * What a schema defines under such a name stays. Returns a copy, and never throws, whatever `native` is.
 *
 * @beta
 */
export function publicNative(native: unknown, options: PublicNativeOptions): JsonValue {
  const carry = options.carryErrorText === true;
  const keep = new Set(options.keepInErrors ?? []);

  /** `isCode`: something says that this text is a code, not a word that a failure left behind. */
  const words = (v: string, isCode: boolean): string => (v === "" || v === REQUEST_FAILED || v === TOOL_FAILED || v === RESULT_UNKNOWN ? v : failureOf("request", { text: v, code: isCode ? v : undefined }, carry).message);

  /** What stands under the name of an error, or is one. `beside`: the code of the object it stands in. */
  const error = (v: JsonValue, under: string, beside?: JsonValue): JsonValue => {
    if (Array.isArray(v)) return v.map((x) => error(x, under));
    const own = v === null ? undefined : options.ownError?.(v);
    if (own !== undefined) return own;
    if (isText(v)) return words(v, v === beside || !SAYS_AN_ERROR.test(under));
    if (!isObject(v)) return v;
    const { code, type, message, ...facts } = publicErrorObject(v, { message: carry });
    const said = v["message"];
    const out: { [k: string]: JsonValue } = { ...facts };
    if (isText(said)) out["message"] = carry && message !== undefined ? message : words(said, said === v["code"]);
    for (const [name, value] of [["code", code], ["type", type]] as const) {
      const kept = typeof value === "number" ? value : publicErrorCode(value);
      if (kept !== undefined) out[name] = kept;
    }
    for (const [name, value] of Object.entries(v)) if (keep.has(name) && name !== "__proto__") out[name] = walk(value);
    // An error in an error, as gateways wrap them: {error: {message, …}}.
    const inner = isText(said) ? [] : Object.entries(v).filter(([name, value]) => plain(name) === "error" && value !== null);
    for (const [name, value] of inner) out[name] = error(value, "error");
    if (!carry && out["message"] === undefined && inner.length === 0) out["message"] = REQUEST_FAILED;
    return out;
  };

  const isError = (v: Members): boolean => {
    if (isText(v["name"]) && /^(?:[A-Z]\w*)?(?:Error|Exception)$/.test(v["name"]) && !Object.keys(v).some((k) => OF_A_TOOL.has(plain(k)))) return true;
    return isText(v["message"]) && isText(v["type"]) && /^(?:error|exception)$/i.test(v["type"]);
  };

  const budget = options.limit ?? readLimit();
  /** What can't be read is no reason to lose the event: only that text goes. */
  const text = (v: string): string => {
    try {
      const read = isData(v) && (isTextType(v) || ANY_TYPE.test(v) || !isOneFile(v)) ? dataText(v, budget) : isOneFile(v) ? v : untilNothingGoes(v, addressOrText);
      return isData(v) && isHeadOfText(v) ? untilNothingGoes(read, publicErrorText) : read;
    } catch {
      return REMOVED;
    }
  };

  /** Below a schema: names are properties that it defines, unless what stands there is no definition. The arguments of a
   *  call can have the same name as a schema. */
  const texts = (v: JsonValue): JsonValue => {
    if (isText(v)) return text(v);
    if (Array.isArray(v)) return v.map(texts);
    if (!isObject(v)) return v;
    const out: { [k: string]: JsonValue } = {};
    const nameOf = publicNames(v);
    for (const [k, x] of Object.entries(v)) {
      const name = plain(k);
      try {
        if (k === "__proto__" || (isCredential(k) && isText(x) && /^(?=.*\d)\S{8,}$/.test(x))) continue;
        if (isSealed(k, x) || isBytes(name, x)) out[nameOf(k)] = x;
        else if (NAMES_AN_ERROR.test(name) && ((isText(x) && /\s/.test(x)) || isTexts(x) || (isObject(x) && isText(x["message"])))) out[nameOf(k)] = error(x, name);
        else out[nameOf(k)] = texts(x);
      } catch {
        out[nameOf(k)] = REMOVED;
      }
    }
    return out;
  };

  const list = (v: readonly JsonValue[]): JsonValue[] => {
    // [["authorization", "…"], …], and the same names and values in one row.
    if (v.length > 0 && v.every((x) => isTexts(x) && x.length === 2)) return (v as string[][]).map(([name, x]) => [text(name!), isCredential(name) ? REMOVED : text(x!)]);
    if (isTexts(v)) return v.map((x, i) => (i % 2 === 1 && v.length % 2 === 0 && isCredential(v[i - 1]) && !isCredential(x) && /[^a-z_ -]/.test(x) ? REMOVED : text(x)));
    return v.map(walk);
  };

  const walk = (v: JsonValue): JsonValue => {
    if (isText(v)) return text(v);
    if (Array.isArray(v)) return list(v);
    if (!isObject(v)) return v;
    if (isError(v)) return error(v, "error");
    const failed = [v["status"], v["state"], v["type"], v["outcome"], v["level"], v["severity"]].some((x) => isText(x) && FAILED.test(x)) || v["isError"] === true || v["is_error"] === true || v["success"] === false || v["ok"] === false;
    const named = isCredential(v["name"]) || isCredential(v["key"]);
    const out: { [k: string]: JsonValue } = {};
    const nameOf = publicNames(v);
    for (const [k, x] of Object.entries(v)) {
      if (k === "__proto__") continue;
      const name = plain(k);
      try {
        if (isSealed(k, x) || isBytes(name, x)) out[nameOf(k)] = x;
        else if (SCHEMAS.has(name)) out[nameOf(k)] = texts(x);
        else if ((isCredential(k) && holds(x)) || isPassword(withoutEncrypted(name), x) || isMadeSecret(withoutEncrypted(name), x)) continue;
        else if (named && name === "value" && holds(x)) out[nameOf(k)] = REMOVED;
        else if (NAMES_AN_ERROR.test(name) || (name === "cause" && isObject(x) && isText(x["message"]))) out[nameOf(k)] = error(x, name, v["code"]); // "cause" alone is an ordinary word
        else if (failed && WORDS_OF_A_FAILURE.test(name) && (isText(x) || isTexts(x))) out[nameOf(k)] = error(x, name, v["code"]);
        else if (/^(?:incomplete|status)details$/.test(name) && isObject(x) && isText(x["reason"])) out[nameOf(k)] = { ...(walk(x) as Members), reason: words(x["reason"], true) };
        else out[nameOf(k)] = walk(x);
      } catch {
        out[nameOf(k)] = REMOVED;
      }
    }
    return out;
  };

  try {
    return walk(toJsonValueSafe(native, { errorMessages: carry }));
  } catch {
    return null; // not known to happen: nothing of what nobody looked at
  }
}
