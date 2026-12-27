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
const REPEATS_A_VALUE: readonly RegExp[] = [
  /\bHeaders\.\w+: \\*"/,
  /" is an invalid header (?:value|name)/,
  /URL that includes credentials/,
  /Failed to parse URL from/,
  /\bReferrer \\*"/,
  /' is not a valid HTTP method/,
];

/** Names whose value is never for a reader, as a header, a setting or a member. */
const NAMES =
  "(?:proxy-)?authorization|(?:x-)?(?:[a-z]{1,20}-){0,3}api[-_]?key|x-[a-z-]{0,30}token|[a-z]{1,20}(?:-[a-z]{1,20}){0,3}-auth|(?:set-)?cookie|(?:access|refresh|id|auth|bearer|session|security)[-_]?token|token|(?:client|app|consumer|shared)[-_]?secret|secret(?:[-_]?access)?(?:[-_]?key)?|private[-_]?key|pass(?:word|wd)|credentials?";
/** Names that say it only in a link. */
const LINK_NAMES = `${NAMES}|key|sig|signature|code|auth|jwt|x-(?:amz|goog)-(?:signature|credential|security-token)`;

/** Where a word begins: also right after a line break that is written as "\\n". */
const START = "(?<=^|[^A-Za-z0-9_]|\\\\[nrt])";

/** A value without quotes, and what follows it after a line break: a key that was broken in two has no form in its
 *  second half. The next line of a list of headers is not part of it. */
const RUN = "[\\w.~+/=%$!*@^|-]+";
const BROKEN = `(?:\\s{0,5}(?:\\\\+[nr]|[\\r\\n])(?:\\\\+[nr]|\\s){0,5}(?![A-Za-z-]{1,60}["'\\\\]{0,4}\\s{0,3}(?::|=[^=\\s,;"']))${RUN}){0,20}`;

/** Looks made by a machine: long enough, with a digit, a capital inside the word, or a sign no word has. */
const partsOf = (s: string): string[] => s.split(/\\+[nr]|\s/);
const isMade = (s: string): boolean => partsOf(s).some((part) => part.length >= 8 && /\d|.[A-Z]|[_=+/]/.test(part));

const RULES: ReadonlyArray<readonly [RegExp, string | ((...found: string[]) => string)]> = [
  // A private key in its usual frame; without an end, all that follows.
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$)/g, REMOVED],
  // user:password@ of an address, its slashes escaped or not. A password with a slash in it ends the address early for
  // a reader of URLs: "http://user:pa" has no port that is a number, so the rest up to the "@" belongs to it.
  [/(:(?:\\?\/){2})[^\s/?#"'<>\\]{1,2000}@/g, `$1${REMOVED}@`],
  [/(:(?:\\?\/){2})[^\s/?#"'<>\\@:]{0,200}:(?!\d{1,5}(?:[/?#\s"'<>\\]|$))[^\s"'<>]{1,400}@/g, `$1${REMOVED}@`],
  [/(%3A%2F%2F)(?:(?!%2F|%3F|%23)[^\s&"'<>]){1,1000}%40/gi, `$1${REMOVED}%40`],
  [/(^|[\s"'(=])[^\s"'(=:/@]{1,200}:[^\s"'/@]{1,400}@(?=[\w.-]{1,200}:\d{2,5}\b)/g, `$1${REMOVED}@`],
  // A member or setting with its value in quotes, the quotes escaped or not: the whole value, whatever is in it.
  [new RegExp(`${START}(${NAMES})(["']?\\s{0,5}[:=]\\s{0,5})"(?:[^"\\\\]|\\\\[\\s\\S])*(?:"|$)`, "gi"), `$1$2"${REMOVED}"`],
  [new RegExp(`${START}(${NAMES})(["']?\\s{0,5}[:=]\\s{0,5})'(?:[^'\\\\]|\\\\[\\s\\S])*(?:'|$)`, "gi"), `$1$2'${REMOVED}'`],
  [new RegExp(`${START}(${NAMES})((\\\\+["'])\\s{0,5}[:=]\\s{0,5}\\3)[\\s\\S]*?(?:(?<!\\\\)\\3|$)`, "gi"), `$1$2${REMOVED}$3`],
  // In a link: any value.
  [new RegExp(`([?&#;](?:${LINK_NAMES})=)[^&#\\s"'<>\\\\]+`, "gi"), `$1${REMOVED}`],
  // Without quotes: after "Bearer" and "Basic", and after a name, when it doesn't look like a word.
  [new RegExp(`${START}(authorization["']?\\s{0,5}[:=]\\s{0,5})(?!(?:(?:Bearer|Basic|Digest|Token)\\s{1,5})?\\[removed\\])(?:(Bearer|Basic|Digest|Token)\\s{1,5})?[^\\s,;"'\\\\]+${BROKEN}`, "gi"), (_all, name, scheme) => `${name}${scheme === undefined ? "" : `${scheme} `}${REMOVED}`],
  [new RegExp(`${START}(${NAMES})(\\s{0,5}[:=]\\s{0,5})([^\\s,;"'&<>()\\\\\\[\\]{}]+${BROKEN})`, "gi"), (all, name, sign, value) => (isMade(value!) ? `${name}${sign}${REMOVED}` : all!)],
  // After "Bearer" and "Basic" a long word is a value as well: "authentication" has 14 letters.
  [new RegExp(`${START}(Bearer|Basic)(\\s{1,5}|%20|\\+)(?!(?:Bearer|Basic)\\b)(${RUN}${BROKEN})`, "gi"), (all, scheme, space, value) => (isMade(value!) || partsOf(value!).some((part) => part.length >= 16) ? `${scheme}${space}${REMOVED}` : all!)],
  // A long value right after the word: "unknown key 7f3a…".
  [new RegExp(`${START}((?:key|token|secret|credential|password)s?(?: provided| given| is| was)?[\\s:='"\`(]{1,5})([A-Za-z0-9_-]{24,})(?![\\w*-])`, "gi"), (all, word, value) => (/\d/.test(value!) ? `${word}${REMOVED}` : all!)],
  // Keys that say what they are.
  [/(?<=^|[^A-Za-z0-9_]|\\[nrt])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g, REMOVED],
  [/(?<=^|[^A-Za-z0-9_]|\\[nrt])(?:sk|pk|rk|gsk|xai|glpat|xox[a-z]|hf|npm|gh[a-z]|github_pat|GOCSPX|whsec|shpat|dop_v1|r8|pplx|tvly|lsv2|fw|nvapi)[-_][\w-]{16,}/g, (all) => (/\d/.test(all!) ? REMOVED : all!)],
  [/(?<=^|[^A-Za-z0-9_]|\\[nrt])(?:AIza[\w-]{20,}|ya29\.[\w-]{10,}|1\/\/0[\w-]{20,}|SG\.[\w-]{10,}\.[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{12,})/g, REMOVED],
];

/**
 * The text of an error as it may go into an event: a text in which Node repeats
 * a header or an address is replaced whole by {@link INVALID_REQUEST_TEXT}, and
 * known forms of keys, tokens and passwords in any other text by `[removed]`.
 * An ordinary reason comes back as it is. Never throws.
 *
 * For any text a package knows to be about a failure, wherever it stands. Not
 * for what a tool or a model wrote: that is content.
 *
 * @beta
 */
export function publicErrorText(text: string): string {
  if (typeof text !== "string") return "";
  try {
    if (REPEATS_A_VALUE.some((message) => message.test(text))) return INVALID_REQUEST_TEXT;
    if (text.includes("ERR_INVALID_URL") && text.includes("input")) return INVALID_REQUEST_TEXT; // the error printed whole
    let out = text;
    for (const [shape, by] of RULES) out = typeof by === "string" ? out.replace(shape, by) : out.replace(shape, by);
    return out;
  } catch {
    // Not known to happen. No text is better than one nobody looked at.
    return INVALID_REQUEST_TEXT;
  }
}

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
    if (typeof fact === "string" && fact.length <= FACT_LENGTH) out[member] = publicErrorText(fact);
  }
  const status = read("status");
  if (typeof status === "number" && Number.isFinite(status)) out["status"] = status;
  return out;
}
