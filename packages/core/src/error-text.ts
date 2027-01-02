/**
 * error-text.ts: the text of an error as it may leave the server.
 *
 * A framework passes on what its provider, a gateway, a tool server or the
 * runtime said. That text can repeat what the request held. Each package runs
 * the text of an error through here before it goes into an event.
 *
 * Known shapes only: it can't tell a value without a known form from any other
 * word. It knows the messages of Node, not those of another runtime.
 */
import { readOnce } from "./read-once.js";
import { remembering, withoutLogin } from "./address-login.js";

const REMOVED = "[removed]";

/**
 * Stands for a whole text in which Node repeats a header or an address.
 *
 * @beta
 */
export const INVALID_REQUEST_TEXT = "The request was not sent: an address or a header it was given is not valid";

/**
 * Node's messages that repeat a value, wherever they stand in a text. The value
 * can hold anything, a quote or a line break too, so nothing of such a text is
 * kept. The beginnings are here as well as the ends: a text can be cut short.
 */
const REPEATS_A_VALUE: ReadonlyArray<readonly [string, RegExp]> = [
  ["Headers.", /\bHeaders\.\w+: \\*"/],
  ["is an invalid header", /" is an invalid header (?:value|name)/],
  ["URL that includes", /URL that includes credentials/],
  ["Failed to parse", /Failed to parse URL from/],
  ["Referrer", /\bReferrer \\*"/],
  ["is not a valid HTTP", /' is not a valid HTTP method/],
];

/** Names whose value is never for a reader, as a header, a setting or a member. Anything may stand before one of them
 *  without a space: `x-api-key`, `OPENAI_API_KEY`, `openaiApiKey`. */
const NAMES =
  "authorization|cookie|token|api[-_ ]?key|secret(?:[-_]?access)?(?:[-_]?key)?|(?:private|account|subscription|access|encryption|signing|master)[-_]?key|pass(?:word|wd|phrase)|pwd|credentials?|-auth";
/** Names that say it only in a link. */
const IN_LINK = "key|sig|signature|code|auth|jwt|x-(?:amz|goog)-(?:signature|credential|security-token)";
const QUOTED = `"(?:[^"\\\\]|\\\\[\\s\\S])*(?:"|$)|'(?:[^'\\\\]|\\\\[\\s\\S])*(?:'|$)`;

/** One character as an address writes it, also when that address stands in another one: `%3D`, `%253D`. */
const ESCAPE = "%(?:25){0,3}";
/** Where a word begins: also right after a character that is written as "\\n", "\\u003d" or "%3D", and so ends in a
 *  letter or a digit of its own. */
const BEFORE = "(?<=^|[^A-Za-z0-9_]|\\\\[nrt]|\\\\u[0-9A-Fa-f]{4}|\\\\x[0-9A-Fa-f]{2}|%(?:25){0,3}[0-9A-Fa-f]{2})";
/** The same for a key that says what it is. People also write a name and an "_" in front of one: `backup_<key>`. After a letter
 *  or a digit it is a part of a word. */
const BEFORE_KEY = BEFORE.replace("A-Za-z0-9_", "A-Za-z0-9");

/** A value without quotes, and what follows it after a line break: a key that was broken in two has no form in its
 *  second half. The next line of a list of headers is not part of it. */
const RUN = "[\\w.~+/=%$!*@^|-]+";
const BROKEN = `(?:\\s{0,5}(?:\\\\+[nr]|[\\r\\n])(?:\\\\+[nr]|\\s){0,5}(?![A-Za-z-]{1,60}["'\\\\]{0,4}\\s{0,3}(?::|=[^=\\s,;"']))${RUN}){0,20}`;

/** Looks made by a machine: long enough, with a digit, a capital inside the word, or a sign no word has. */
const partsOf = (s: string): string[] => s.split(/(?<!\\)\\+[nr]|\s/);
const isMade = (s: string): boolean => partsOf(s).some((part) => part.length >= 8 && /\d|.[A-Z]|[_=+/]/.test(part));
/** The same, or longer than a word: "authentication" has 14 letters. */
const isValue = (s: string): boolean => isMade(s) || partsOf(s).some((part) => part.length >= 16);
/** Not one of the names that a message can list: "password", "client_secret_basic". */
const isListed = (quoted: string): boolean => /\d/.test(quoted) ? quoted.length >= 10 : quoted.length >= 18 && /[A-Z+/=]/.test(quoted);
const quoteOf = (quoted: string): string => quoted.charAt(0);

const SCHEMES = "(?:bearer|basic|digest|token|api-?key|key|bot|oauth|shared(?:access)?key|negotiate|ntlm|aws4-hmac-sha256)";
const SCHEME = new RegExp(`^${SCHEMES}$`, "i");

/**
 * What follows `authorization:` without quotes. The first word goes whatever it
 * is, a known scheme aside, then all up to the last that can be a value, then the
 * `name=value` pairs of a signature.
 */
function authorization(_all: string, name: string, words: string, broken: string, pairs: string): string {
  const found = words.split(/(\s+)/);
  const hasScheme = SCHEME.test(found[0]!) && found.length > 1;
  let end = hasScheme ? 3 : 1;
  for (let i = end + 1; i < found.length; i += 2) if (isValue(found[i]!)) end = i + 1;
  const rest = found.slice(end).join("");
  const [from, to] = [hasScheme ? found[0]!.length + found[1]!.length : 0, words.length - rest.length];
  const stays = rest === "" ? "" : beginOfNext(words, from, to); // at the end of all, `replaced` looks for it
  return `${name}${hasScheme ? `${found[0]} ` : ""}${REMOVED}${stays}${rest}${rest === "" ? "" : broken}${rest === "" && isValue(pairs) ? "" : pairs}`;
}

/** How many providers begin their keys. */
const PREFIX = "(?:sk|pk|rk|gsk|xai|glpat|xox[a-z]|hf|npm|gh[a-z]|github_pat|GOCSPX|whsec|shpat|dop_v1|r8|pplx|tvly|lsv2|fw|nvapi)[-_]";
/** Looks for the last sign of such a beginning first, which most places don't have. */
const HAS_PREFIX = new RegExp(`[-_](?<=${PREFIX})`, "i");
/** A pattern or a function, what takes the place of what a pattern finds, and what a text has to hold, in small letters, or the pattern finds nothing: one of each
 *  list. To look for a few words is much faster than to try the pattern at every place. */
type Rule = readonly [RegExp | ((text: string) => string), string | ((...found: string[]) => string), ...needs: ReadonlyArray<readonly string[] | RegExp>];
const OF_JWT = ["eyj"];
const OF_AWS = ["akia", "asia"];
const OF_OTHERS = ["aiza", "aq.ab", "ya29.", "1//0", "sg."];
const OF_OTHERS_OR_AWS = [...OF_OTHERS, ...OF_AWS];
/** Keys that say what they are. Each pattern first looks for the beginning of one, and only there for what stands before it:
 *  that look back at every place of a text takes longer than all the rest. */
const KEYS: readonly Rule[] = [
  // It takes also a word without the dots, and leaves it as it is: each dash in it could be the place before a new one,
  // and reading on from every dash takes seconds for a long text.
  [new RegExp(`(?=eyJ)${BEFORE_KEY}eyJ[\\w-]{5,}(\\.[\\w-]{5,}(?:\\.[\\w-]*)?)?`, "g"), (all, rest) => (rest === undefined ? all! : REMOVED), OF_JWT],
  [new RegExp(`(?=${PREFIX})${BEFORE}${PREFIX}[\\w-]{16,}`, "g"), (all) => (/\d/.test(all!) ? REMOVED : all!), HAS_PREFIX],
  // After an "_" also a part of a longer name begins like that, `users_pk_created_at_2024_01`: there the rest has to look like one.
  [new RegExp(`(?=${PREFIX})(?<=_)${PREFIX}[\\w-]{16,}`, "g"), (all) => (all!.split(/[-_]/).some((part) => part.length >= 10 && /\d/.test(part) && /[A-Za-z]/.test(part)) ? REMOVED : all!), HAS_PREFIX],
  // Each takes all that can belong to it, and asks for a digit only then: a look ahead from every place takes seconds.
  [new RegExp(`(?=AKIA|ASIA)(?<=_)(?:AKIA|ASIA)[A-Z0-9]{16,}`, "g"), (all) => (/\d/.test(all!) ? REMOVED : all!), OF_AWS],
  [new RegExp(`(?=AIza|AQ\\.Ab|ya29|1//0|SG\\.)(?<=_)(?:(?:AIza|AQ\\.Ab|ya29\\.|1//0)[\\w-]{20,}|SG\\.[\\w-]{10,}\\.[\\w-]{10,})`, "g"), (all) => (/\d/.test(all!.slice(4)) ? REMOVED : all!), OF_OTHERS],
  [new RegExp(`(?=AIza|AQ\\.Ab|ya29|1//0|SG\\.|AKIA|ASIA)${BEFORE}(?:AIza[\\w-]{20,}|AQ\\.Ab(?=[\\w-]*\\d)[\\w-]{20,}|ya29\\.[\\w-]{10,}|1//0[\\w-]{20,}|SG\\.[\\w-]{10,}\\.[\\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{12,})`, "g"), REMOVED, OF_OTHERS_OR_AWS],
];

/**
 * A login: what stands before its name, the name and a colon, the password, and an "@" with something after it. A pattern for all of it
 * reads the same 400 signs again for each colon before an "@". So each part has its own, and {@link withoutLogins} reads a text once.
 */
type Login = {
  /** What stands before the name, which stays, and the name with its colon. The next one can begin at that colon. */
  begin: RegExp;
  /** The first sign that no password has. */
  stop: RegExp;
  /** The "@" with what has to follow. */
  at: RegExp;
  /** Whether a password can have an "@" in it. */
  canHaveAt: boolean;
  /** One of these has to stand in the password, and it has to have 8 signs. */
  has?: RegExp;
};
const NAME_AND_COLON = `(^|[\\s"'(=])[^\\s"'(=:/@]{1,200}:`;
const LOGINS: readonly Login[] = [
  // user:password@ of an address, its slashes escaped or not. A password with a slash in it ends the address early for
  // a reader of URLs: "http://user:pa" has no port that is a number, so the rest up to the "@" belongs to it. A next
  // parameter doesn't: an "@" in `r=https://a.example&hint=me@b.example` is that of a mail address.
  {
    begin: /(:(?:\\?\/){2})(?!\[[0-9A-Fa-f:.]{2,45}\])[^\s/?#"'<>\\@:]{0,200}:(?!\d{1,5}(?:[/?#&\s"'<>\\]|[,;|][a-z][\w+.-]{0,30}:\/\/|$))/g,
    stop: /[\s"'<>]|&[\w.-]{1,60}=/g,
    at: /@/g,
    canHaveAt: true,
  },
  // The same as Go writes it for a database: `user:password@tcp(host:3306)/name`, `user:password@/name?charset=utf8`. Without a
  // parameter the password has to look like one: `from:src@/components` is a path.
  { begin: new RegExp(NAME_AND_COLON, "g"), stop: /[\s"']/g, at: /@(?=(?:tcp|udp|unix)[46]?\()/g, canHaveAt: true },
  { begin: new RegExp(NAME_AND_COLON, "g"), stop: /[\s"'/@]/g, at: /@(?=\/[\w.-]{0,100}\?\w{1,60}=)/g, canHaveAt: false },
  { begin: new RegExp(NAME_AND_COLON, "g"), stop: /[\s"'/@]/g, at: /@(?=\/[\w.-]{1,100}(?:$|[\s"',:;)]))/g, canHaveAt: false, has: /\d|[^\s"'/@][A-Z]|[_=+]/g },
  { begin: new RegExp(NAME_AND_COLON, "g"), stop: /[\s"'/@]/g, at: /@(?=[\w.-]{1,200}:\d{2,5}\b)/g, canHaveAt: false },
];
/** So long a password can be. */
const LONGEST_PASSWORD = 400;
/** The places where `shape` is found, asked for from the left to the right: the first one from `from` on, or the end of the text. */
function placesOf(shape: RegExp, text: string): (from: number) => number {
  let place = -1;
  return (from) => {
    if (place < from) {
      shape.lastIndex = from;
      place = shape.exec(text)?.index ?? text.length;
    }
    return place;
  };
}
/** The text with `[removed]` in place of each such login, the "@" stays. */
function withoutLoginsLike({ begin, stop, at, canHaveAt, has }: Login, text: string): string {
  const ats = placesOf(at, text);
  if (ats(0) === text.length) return text;
  const [stops, signs] = [placesOf(stop, text), has && placesOf(has, text)];
  let out = "";
  let done = 0;
  begin.lastIndex = 0;
  for (let found = begin.exec(text); found !== null; found = begin.exec(text)) {
    const password = begin.lastIndex;
    const end = Math.min(stops(password), password + LONGEST_PASSWORD);
    // The first "@", and where a password can have some in it, the last one.
    let last = -1;
    const first = ats(password + 1);
    if (first === text.length) break;
    if (first <= end) {
      last = first;
      if (canHaveAt) for (let next = ats(last + 1); next <= end && next < text.length; next = ats(last + 1)) last = next;
    }
    const isOne = last !== -1 && (signs === undefined || (last - password >= 8 && signs(password) < last));
    if (isOne) {
      out += text.slice(done, found.index) + found[1] + REMOVED;
      done = begin.lastIndex = last;
      begin.lastIndex++;
    } else begin.lastIndex = Math.max(found.index + 1, password - 1);
  }
  return out + text.slice(done);
}
/** An address with a user alone or with an "@" in what follows, and the same escaped. */
const USER = /(:(?:\\?\/){2})(?:(?!&[\w.-]{1,60}=)[^\s/?#"'<>\\]){1,2000}@/g;
const ESCAPED_USER = /(%3A%2F%2F)(?:(?!%2F|%3F|%23|%7C|%22|%26[\w.-]{1,60}(?:%3D|=))[^\s&"'<>]){1,1000}%40/gi;
/** `text.replace(shape, …)`, up to the last `end` of the text: nothing behind it can be part of such an address. */
function withoutUserLike(shape: RegExp, text: string, end: string): string {
  const to = text.lastIndexOf(end) + end.length;
  return to < end.length ? text : text.slice(0, to).replace(shape, `$1${REMOVED}${end}`) + text.slice(to);
}

/** What stands around a name and its value in an escaped text: spaces, quotes. */
const GAP = `(?:${ESCAPE}(?:20|0[9AD])|[\\s+]){0,3}`;
const QUOTE = `(?:${ESCAPE}2[27]|\\\\{0,8}["'])?`;
/** The sign between a name and its value, escaped; how often it is escaped is `depth`. */
const SIGN = (signs: string): string => `(?:%(?<depth>(?:25){0,3})3${signs}|\\\\u003${signs})`;
/** A value after such a sign, up to a space, quote, comma, "&", "#" or ";" that is escaped as often. One that is escaped
 *  more often belongs to the value. */
const ESCAPED_VALUE = `((?:(?!%\\k<depth>(?:2[02367C]|3B|0[AD]))[^\\s&#"'<>,;\\\\])+)`;
/** The signs that a made value can have, as themselves. */
const withSigns = (value: string): string => value.replace(/%(?:25){0,3}(?:2[BDF]|3D)/gi, "=");

/** As the rules for a name and its value, where the sign between them is escaped. */
const nameAndValue = (sign: string): RegExp => new RegExp(`(${NAMES})(${QUOTE}${GAP}${sign}${GAP}${QUOTE}(?:(?:bearer|basic|digest|token)(?:${ESCAPE}20|[\\s+]){1,3})?)${ESCAPED_VALUE}`, "gi");
const ESCAPED = nameAndValue(SIGN("[AD]"));
/** In an address the sign can also stand as it is, after a "?" or a "/" that is escaped. */
const IN_ADDRESS = nameAndValue(`(?:${SIGN("[AD]")}|=)`);
const escaped = (all: string, name: string, sign: string, _depth: string | undefined, value: string): string =>
  isMade(withSigns(value)) || (/pass|pwd/i.test(name) && /3d|=/i.test(sign)) || (/^auth/i.test(name) && isValue(value)) ? `${name}${sign}${REMOVED}` : all;

/** A private key in its usual frame; without an end, all that follows. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$)/g;

/** Each of {@link NAMES} has one of these in it. */
export const IN_NAMES = ["authorization", "cookie", "token", "key", "secret", "passw", "passphrase", "pwd", "credential", "-auth"];
const IN_LINK_NAMES = [...IN_NAMES, "sig", "code", "auth", "jwt", "x-amz-", "x-goog-"];
const [AUTHORIZATION, COOKIE, PASSWORDS, SCHEME_WORDS] = [["authorization"], ["cookie"], ["passw", "passphrase", "pwd"], ["bearer", "basic"]];
const QUOTES = ['"', "'"];
const ESCAPED_QUOTES = ['\\"', "\\'"];
/** What follows `Bearer` or `Basic`. */
const SCHEME_AND_VALUE: Rule = [new RegExp(`(?=Bearer|Basic)${BEFORE_KEY}(Bearer|Basic)(\\s{1,5}|${ESCAPE}20|\\+)(?!(?:Bearer|Basic)\\b)(${RUN}${BROKEN})`, "gi"), (all, scheme, space, value) => (isValue(value!) ? `${scheme}${space}${REMOVED}` : all!), SCHEME_WORDS];
const RULES: readonly Rule[] = [
  // A member or setting with its value in quotes, or a list of them: the whole value, whatever is in it. The quotes can
  // be escaped, any number of times.
  [new RegExp(`(${NAMES})(["']?\\s{0,5}[:=]\\s{0,5}\\[\\s{0,20})(${QUOTED})(?:\\s{0,20},\\s{0,20}(?:${QUOTED}))*`, "gi"), (_all, name, sign, first) => `${name}${sign}${quoteOf(first!)}${REMOVED}${quoteOf(first!)}`, IN_NAMES, ["["], QUOTES],
  [new RegExp(`(${NAMES})(["']?\\s{0,5}[:=]\\s{0,5}b?)(${QUOTED})`, "gi"), (_all, name, sign, value) => `${name}${sign}${quoteOf(value!)}${REMOVED}${quoteOf(value!)}`, IN_NAMES, QUOTES],
  [new RegExp(`(${NAMES})((\\\\+["'])\\s{0,5}[:=]\\s{0,5}\\[\\s{0,20}\\3)[\\s\\S]*?(?:(?<!\\\\)\\3(?=\\s{0,20}\\])|$)`, "gi"), `$1$2${REMOVED}$3`, IN_NAMES, ESCAPED_QUOTES],
  [new RegExp(`(${NAMES})((\\\\+["'])\\s{0,5}[:=]\\s{0,5}\\3)[\\s\\S]*?(?:(?<!\\\\)\\3|$)`, "gi"), `$1$2${REMOVED}$3`, IN_NAMES, ESCAPED_QUOTES],
  // Name and value beside each other, as in a list of headers. A list of names has the same form, so only a value goes.
  [new RegExp(`(${NAMES})(["']\\s{0,20},\\s{0,20}b?)(${QUOTED})`, "gi"), (all, name, sign, value) => (isListed(value!) ? `${name}${sign}${quoteOf(value!)}${REMOVED}${quoteOf(value!)}` : all!), IN_NAMES, QUOTES, [","]],
  [new RegExp(`(${NAMES})((\\\\+["'])\\s{0,20},\\s{0,20}\\3)([\\s\\S]*?)(?:(?<!\\\\)\\3|$)`, "gi"), (all, name, sign, quote, value) => (isListed(value!) ? `${name}${sign}${REMOVED}${quote}` : all!), IN_NAMES, ESCAPED_QUOTES, [","]],
  [new RegExp(`(<[\\w:.-]{0,40}(?:${NAMES})(?:\\s[^<>]{0,200})?>)[^<]+`, "gi"), `$1${REMOVED}`, IN_NAMES, ["<"]],
  // In a link: any value, but for a short "code", which is mostly an error's.
  [new RegExp(`([?&#;](?:[\\w.-]{0,40}(?:${NAMES})|${IN_LINK})=)([^&#\\s"'<>\\\\]+)`, "gi"), (all, name, value) => (/[?&#;]code=$/i.test(name!) && value!.length < 8 ? all! : `${name}${REMOVED}`), IN_LINK_NAMES, ["="], ["?", "&", "#", ";"]],
  [new RegExp(`((?:[?&#;]|${ESCAPE}(?:3F|26|23|3B))(?:[\\w.-]{0,40}(?:${NAMES})|${IN_LINK})${SIGN("D")})${ESCAPED_VALUE}`, "gi"), (all, name, _depth, value) => (/(?:[?&#;]|3F|26|23|3B)code\\*(?:%(?:25){0,3}|u00)3D$/i.test(name!) && value!.length < 8 ? all! : `${name}${REMOVED}`), IN_LINK_NAMES, ["%", "\\u003d"]],
  [ESCAPED, escaped as (...found: string[]) => string, IN_NAMES, ["%", "\\u003"]],
  // Without quotes.
  [new RegExp(`(authorization["']?\\s{0,5}[:=]\\s{0,5})(?!\\s{0,5}(?:${SCHEMES}[^\\S\\r\\n]{1,5})?\\[removed\\])([^\\s,;"'\\\\]+(?:[^\\S\\r\\n]{1,5}(?![\\w-]{1,40}="|[A-Za-z_-]{0,40}authorization["']?\\s{0,5}[:=])[^\\s,;"'\\\\]+){0,3})(${BROKEN})((?:(?:[^\\S\\r\\n]|,){1,5}[\\w-]{1,40}=(?:"[^"\\\\]{0,500}"|[^\\s,;"'\\\\]+)){0,10})`, "gi"), authorization as (...found: string[]) => string, AUTHORIZATION],
  [withoutCookies, "", COOKIE, ["="]],
  [new RegExp(`(pass(?:word|wd|phrase)|pwd)(=)(?!\\[removed\\])[^\\s,;"'<>\\\\]+${BROKEN}`, "gi"), `$1$2${REMOVED}`, PASSWORDS, ["="]],
  [new RegExp(`(${NAMES})(\\s{0,5}[:=]\\s{0,5})([^\\s,;"'&<>()\\\\\\[\\]{}]+${BROKEN})`, "gi"), (all, name, sign, value) => (isMade(value!) ? `${name}${sign}${REMOVED}` : all!), IN_NAMES, [":", "="]],
  SCHEME_AND_VALUE,
  // A long value right after the word: "unknown key 7f3a…".
  [new RegExp(`((?:key|token|secret|credential|password)s?(?: provided| given| is| was)?[\\s:=,'"\`(]{1,5})([A-Za-z0-9_-]{24,})(?![\\w-]|\\*\\*)`, "gi"), (all, word, value) => (/\d/.test(value!) ? `${word}${REMOVED}` : all!), IN_NAMES],
  ...KEYS,
];

/** The signs with which a program colours its output, also as a log in JSON or a source text writes them. */
const COLOURS = /(?:(?:\x1b|\\(?:u001b|x1b|033|e))\[[0-9;]{0,20}[A-Za-z])+/gi;
const WORD = /\w/;
/** How a key begins that says what it is, and the words before one that doesn't. */
const BEGINS = /eyJ|(?:sk|pk|rk|gsk|xai|glpat|xox[a-z]|hf|npm|gh[a-z]|github_pat|GOCSPX|whsec|shpat|dop_v1|r8|pplx|tvly|lsv2|fw|nvapi)[-_]|AIza|AQ\.Ab|ya29\.|1\/\/0|SG\.|AKIA|ASIA|bearer|basic/iy;
const BEFORE_ONE = /(?:key|token|secret|credential|password)s?$|(?:bearer|basic)$/i;
/** The text without its signs: `joined`, since a sign can stand in the middle of a key, and `parted`, with a space for a
 *  sign where a key begins right after a word. */
function withoutColours(text: string): { joined: string; parted: string } {
  if (!text.includes("\x1b") && !text.includes("\\")) return { joined: text, parted: text };
  const pieces: string[] = [];
  const inWords: number[] = [];
  let [from, length] = [0, 0];
  for (const { 0: signs, index } of text.matchAll(COLOURS)) {
    pieces.push(text.slice(from, index));
    length += index - from;
    from = index + signs.length;
    if (WORD.test(text.charAt(index - 1)) && WORD.test(text.charAt(from))) inWords.push(length);
  }
  if (from === 0) return { joined: text, parted: text };
  const joined = pieces.join("") + text.slice(from);
  const cuts = inWords.filter((at) => {
    BEGINS.lastIndex = at;
    return BEGINS.test(joined) || BEFORE_ONE.test(joined.slice(Math.max(0, at - 12), at));
  });
  return { joined, parted: [0, ...cuts].map((at, n) => joined.slice(at, cuts[n])).join(" ") };
}

/** So often one text is read. What still changes then stays behind whole: no ordinary text does. */
const READINGS = 5;

/** The same until no sign is left: one that stands inside of another leaves a new one. */
function withoutAllColours(text: string): { joined: string; parted: string } | undefined {
  let { joined, parted } = withoutColours(text);
  for (let n = 1, before = text; joined !== before; n++) {
    if (n > READINGS) return undefined;
    before = joined;
    joined = withoutColours(joined).joined;
    parted = withoutColours(parted).parted;
  }
  return { joined, parted };
}

/**
 * The text of an error as it may go into an event: a text in which Node repeats
 * a header or an address is replaced whole by {@link INVALID_REQUEST_TEXT}, and
 * known forms of keys, tokens and passwords in any other text by `[removed]`.
 * An ordinary reason comes back as it is. Never throws. A text with colour signs
 * is read without them, and loses them only if something is removed.
 *
 * A text that comes back changed has `[removed]` in it, or is {@link INVALID_REQUEST_TEXT}.
 *
 * For any text a package knows to be about a failure, wherever it stands. Not
 * for what a tool or a model wrote: that is content.
 *
 * @beta
 */
export function publicErrorText(text: string): string {
  if (typeof text !== "string") return "";
  try {
    return cleaned(text);
  } catch {
    // Not known to happen. No text is better than one nobody looked at.
    return INVALID_REQUEST_TEXT;
  }
}
const cleaned = readOnce((text) => untilNothingGoes(text, readWithColours));
function readWithColours(text: string): string {
  const plains = withoutAllColours(text);
  if (plains === undefined) return REMOVED;
  const { joined, parted } = plains;
  for (const plain of joined === text ? [] : parted === joined ? [joined] : [parted, joined]) {
    const cleaned = read(plain);
    if (cleaned !== plain) return cleaned;
  }
  return read(text);
}

/** Most texts have none, and looking for it is slow. */
const mayHaveUserinfo = (text: string): boolean => text.includes("@") || (text.includes("%") && /%(?:25)*40/.test(text));
/** What stands for `[removed]@` while the addresses are read: a part of a host's name, so that one without its login isn't found
 *  again. */
const HELD = [[`${REMOVED}@`, "login-is-removed--x."], [`${REMOVED}%40`, "login-is-removed--y."]] as const;

/** Reads a text until nothing more goes. A text in which nothing goes is read once. */
export function untilNothingGoes(text: string, reading: (text: string) => string): string {
  return remembering(() => {
    let out = text;
    for (let n = 0; n <= READINGS; n++) {
      const next = reading(out);
      if (next === out) return out;
      out = next;
    }
    return REMOVED;
  });
}

function read(text: string): string {
  if (REPEATS_A_VALUE.some(([has, message]) => text.includes(has) && message.test(text))) return INVALID_REQUEST_TEXT;
  if (text.includes("ERR_INVALID_URL") && text.includes("input")) return INVALID_REQUEST_TEXT; // the error printed whole
  let out = withoutUserinfo(text.includes("PRIVATE KEY-----") ? text.replace(PRIVATE_KEY, REMOVED) : text);
  return withRules(out, RULES);
}

/** The word before a value, with the value; and the beginnings of keys that have a sign in them at which another key ends. */
const NEXT = new RegExp(
  [
    // In quotes, and behind these two names, any value goes.
    `(?<any>(?:${NAMES})["']?\\s{0,5}[:=]\\s{0,5}["']|(?:authorization["']?|cookie)\\s{0,5}[:=]\\s{0,5}[^\\s,;"'\\\\])`,
    `(?:bearer|basic)(?:\\s{1,5}|${ESCAPE}20|\\+)(?<a>[^\\s,;"'&<>()\\\\]{8,})`,
    `(?:${NAMES})["']?\\s{0,5}[:=]\\s{0,5}["']?(?<b>[^\\s,;"'&<>()\\\\]{8,})`,
    `(?:key|token|secret|credential|password)s?(?: provided| given| is| was)?[\\s:=,'"\`(]{1,5}(?<c>[\\w-]{24,})`,
  ].join("|"),
  "iy",
);
const NEXT_KEY = /AIza[\w-]{20,}|AQ\.Ab[\w-]{20,}|ya29\.[\w-]{10,}|1\/\/0[\w-]{20,}|SG\.[\w-]{10,}\.[\w-]{10,}/y;
/** The letters and signs with which {@link NEXT} and {@link NEXT_KEY} begin, by their number: most places have none of them. */
const FIRST_OF_NEXT = new Set([..."abcekmpstABCEKMPST"].map((sign) => sign.charCodeAt(0)));
const FIRST_OF_NEXT_KEY = new Set([..."ASy1"].map((sign) => sign.charCodeAt(0)));
/** So far before the end of a match the next key can begin, and so much of what follows says whether it does. */
const [BEFORE_END, AFTER_END] = [40, 100];
/** Something goes that stands in `text` up to `end`. It can end in the beginning of the next key, or in the word before it: that, or
 *  nothing. It has to stay, and goes in the next reading. */
function beginOfNext(text: string, begin: number, end: number): string {
  const next = nextWord(text, begin, end);
  if (next === "") return "";
  // The line breaks before it stay too: two settings on two lines stay two lines.
  let from = end - next.length;
  while (from > begin + 1 && (text[from - 1] === "\n" || text[from - 1] === "\r")) from--;
  return text.slice(from, end);
}
function nextWord(text: string, begin: number, end: number): string {
  const from = Math.max(begin + 1, end - BEFORE_END);
  let near: string | undefined;
  for (let place = from; place < end; place++) {
    const first = text.charCodeAt(place);
    const [canBeName, canBeKey] = [FIRST_OF_NEXT.has(first), FIRST_OF_NEXT_KEY.has(first)];
    if (!canBeName && !canBeKey) continue;
    near ??= text.slice(from, end + AFTER_END);
    const at = place - from;
    NEXT.lastIndex = NEXT_KEY.lastIndex = at;
    const found = canBeName ? NEXT.exec(near) : null;
    if (found !== null && NEXT.lastIndex > end - from) {
      const { any, a, b, c } = found.groups!;
      if (any !== undefined || isValue((a ?? b ?? c)!)) return near.slice(at, end - from);
    }
    if (canBeKey && NEXT_KEY.test(near) && NEXT_KEY.lastIndex > end - from) return near.slice(at, end - from);
  }
  return "";
}
/** `text.replace(shape, by)`, with {@link beginOfNext}. */
function replaced(text: string, shape: RegExp, by: string | ((...found: string[]) => string)): string {
  const parts = typeof by === "string" ? by.split(/\$(\d)/) : []; // a text, the number of a group, a text, and so on
  return text.replace(shape, (...found: string[]) => {
    const all = found[0]!;
    const now = typeof by === "string" ? parts.map((part, i) => (i % 2 === 0 ? part : (found[Number(part)] ?? ""))).join("") : by(...found);
    if (now === all) return now;
    // Behind the groups stand the place and the whole text, and the groups by name if there are any.
    const begin = found[found.length - (typeof found.at(-1) === "string" ? 2 : 3)] as unknown as number;
    return withNext(now, text, begin, begin + all.length);
  });
}
/** `now` takes the place of what stands in `text` from `begin` to `end`. */
function withNext(now: string, text: string, begin: number, end: number): string {
  const stays = beginOfNext(text, begin, end);
  return now.endsWith(stays) ? now : now + stays;
}
/** What follows `cookie:` without quotes: a name, a "=" and all up to the end of the line. */
function withoutCookies(text: string): string {
  const [sign, stops, ends] = [/cookie\s{0,5}[:=]\s{0,5}/gi, placesOf(/[\s"'\\=]/g, text), placesOf(/[\r\n"'\\]/g, text)];
  let out = "";
  let done = 0;
  for (let found = sign.exec(text); found !== null; found = sign.exec(text)) {
    const value = sign.lastIndex;
    const name = stops(value);
    if (text[name] !== "=" || name === value || name - value > 200 || text.slice(value, value + REMOVED.length).toLowerCase() === REMOVED) continue;
    const end = ends(name);
    out += text.slice(done, found.index) + withNext(found[0] + REMOVED, text, found.index, end);
    done = sign.lastIndex = end;
  }
  return out + text.slice(done);
}

/** All lists of words that a rule can ask for. A sign, such as a quote, is in nearly every text. */
const WORDS: ReadonlyArray<readonly string[]> = [IN_NAMES, IN_LINK_NAMES, AUTHORIZATION, COOKIE, PASSWORDS, SCHEME_WORDS, OF_JWT, OF_AWS, OF_OTHERS, OF_OTHERS_OR_AWS];
const IS_OF_WORDS: ReadonlySet<readonly string[]> = new Set(WORDS);
const ALL_WORDS = [...new Set(WORDS.flat())];
const oneOf = (words: readonly string[], flags = ""): RegExp => new RegExp(words.map((word) => word.replace(/\./g, "\\.")).join("|"), flags);
const ONE_OF_THE_WORDS = oneOf(ALL_WORDS);
/** From this length on a text is read once for all the words. To look for each by itself takes long where a text is full of its beginning. */
const LONG_TEXT = 10_000;
/** Those of the words that a text has in it. Each that is found is left out from there on. */
function wordsIn(small: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (let [left, from] = [ALL_WORDS, 0]; left.length > 0; ) {
    const shape = oneOf(left, "g");
    shape.lastIndex = from;
    const next = shape.exec(small);
    if (next === null) break;
    found.add(next[0]);
    from = next.index;
    left = left.filter((word) => word !== next[0]);
  }
  return found;
}
/** The text after all of these rules, each on what the one before has left. */
function withRules(text: string, rules: readonly Rule[]): string {
  let out = text;
  // Looked up once. What a rule takes out can only make a rule too many run after it, and every text that changed is read again.
  const small = text.toLowerCase();
  // Most texts have none of the words, and one look for all of them says so.
  const hasNone = !ONE_OF_THE_WORDS.test(small);
  const words = hasNone || text.length < LONG_TEXT ? undefined : wordsIn(small);
  const known = new Map<readonly string[], boolean>();
  const holds = (some: readonly string[] | RegExp): boolean => {
    if (some instanceof RegExp) return some.test(small);
    if (hasNone && IS_OF_WORDS.has(some)) return false;
    let is = known.get(some);
    if (is === undefined) known.set(some, (is = some.some((word) => (words !== undefined && IS_OF_WORDS.has(some) ? words.has(word) : small.includes(word)))));
    return is;
  };
  for (const rule of rules) {
    if (!rule.every((some, i) => i < 2 || holds(some as readonly string[] | RegExp))) continue;
    const next = typeof rule[0] === "function" ? rule[0](out) : replaced(out, rule[0], rule[1]);
    if (next === out) continue;
    out = next;
  }
  return out;
}

/** A text or an address without the user and password of an address in it, the rest as it is. The patterns take the usual forms
 *  and leave the host. Of any other form that a browser opens too, the whole address goes. */
export function withoutUserinfo(text: string): string {
  if (!mayHaveUserinfo(text)) return text;
  const [ofAddress, ...ofDatabases] = LOGINS as readonly [Login, ...Login[]];
  let usual = withoutUserLike(ESCAPED_USER, withoutLoginsLike(ofAddress, withoutUserLike(USER, text, "@")), "%40");
  for (const login of ofDatabases) usual = withoutLoginsLike(login, usual);
  const held = HELD.reduce((out, [mark, name]) => out.replaceAll(mark, name), usual);
  const read = withoutLogin(held, beginOfNext);
  return read === held ? usual : HELD.reduce((out, [mark, name]) => out.replaceAll(name, mark), read);
}

/** A text without the keys that say what they are, the rest as it is. */
export const withoutKeys = (text: string): string => (text.length < SHORTEST_KEY ? text : withRules(text, KEYS));
/** A text without what follows `Bearer` or `Basic` in it, the rest as it is. */
export const withoutSchemes = (text: string): string => withRules(text, [SCHEME_AND_VALUE]);
/** Each of {@link KEYS} finds nothing shorter. An address can have very many parts, and most of them are short. */
const SHORTEST_KEY = 14;

/** What stands before a name in a link that is no user's secret: it signs the link, or says where a list goes on. */
const OF_A_LINK = /(?:x-(?:amz|goog)-[\w-]{0,30}|(?:page|next|continuation|cursor|sync)[-_.]?)$/i;
/** The same for a part of an address, which can hold another address or a text, escaped. */
export const withoutKeysInAddress = (part: string): string =>
  withoutKeys(
    part.replace(IN_ADDRESS, (all: string, name: string, sign: string, depth: string | undefined, value: string, at: number) =>
      OF_A_LINK.test(part.slice(Math.max(0, at - 40), at)) ? all : escaped(all, name, sign, depth, value),
    ),
  );

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The code of a failure as it may go into an event: `code` itself when it is a
 * short name without spaces and holds no known form of a key, else undefined.
 *
 * @beta
 */
export function publicErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && CODE.test(code) && publicErrorText(code) === code ? code : undefined;
}

/** What an error object may say: its message, and short facts for a program. */
const FACTS = ["name", "message", "code", "type", "param", "request_id", "requestId"] as const;
const FACT_LENGTH = 200;
const MESSAGE_LENGTH = 10_000;

/**
 * What may go out of an error that is an object: its `message`, and `name`,
 * `code`, `type`, `param`, `request_id` and `requestId` where they are a short
 * text or a number, each text as {@link publicErrorText} gives it; and `status`
 * where it is a number. Everything else stays behind: headers, bodies,
 * addresses, causes and whatever a later version adds. With `message: false`
 * the message stays behind too. Reads each member once, and never throws.
 *
 * @beta
 */
export function publicErrorObject(error: unknown, options: { message?: boolean } = {}): { [member: string]: string | number } {
  const out: { [member: string]: string | number } = {};
  const withMessage = options.message !== false;
  if ((typeof error !== "object" && typeof error !== "function") || error === null) {
    return withMessage && typeof error === "string" ? { message: publicErrorText(error).slice(0, MESSAGE_LENGTH) } : out;
  }
  const read = (member: string): unknown => {
    try {
      return (error as { [member: string]: unknown })[member];
    } catch {
      return undefined;
    }
  };
  for (const member of FACTS) {
    if (member === "message") {
      const message = withMessage ? read(member) : undefined;
      if (typeof message === "string") out[member] = publicErrorText(message).slice(0, MESSAGE_LENGTH);
      continue;
    }
    const fact = read(member);
    if (typeof fact === "number" && Number.isFinite(fact)) out[member] = fact;
    // Without the message, a sentence in another member would say it all the same.
    if (typeof fact === "string" && fact.length <= FACT_LENGTH && (withMessage || !/\s/.test(fact))) out[member] = publicErrorText(fact);
  }
  const status = read("status");
  if (typeof status === "number" && Number.isFinite(status)) out["status"] = status;
  return out;
}
