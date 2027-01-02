import { addressWithoutLogin, withoutLogins } from "./address-login.js";
import { publicAsk } from "./public-ask.js";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { AGJSON_VERSION } from "./agjson.js";
import { publicErrorCode, publicErrorText } from "./error-text.js";
import { checkAgInput } from "./input-check.js";
import { publicNative, readLimit } from "./public-native.js";

/**
 * Every pattern of the cleaning functions reads a text of twice the length in about twice the time. A pattern that
 * starts again at each place of a long word, and reads to its end each time, stops a server for seconds.
 *
 * The patterns are not listed here. They are collected while the functions work, so a new one is tested as well.
 */
const original = { replace: String.prototype.replace, split: String.prototype.split, test: RegExp.prototype.test, exec: RegExp.prototype.exec };
type Read = (text: string) => unknown;
/**
 * The pattern anew, in a realm of its own. Here the engine reads every pattern the long way from the moment that
 * RegExp.prototype was changed, also after it was changed back.
 */
const anew = runInNewContext(`(source, flags, how, by) => {
  const pattern = new RegExp(source, flags);
  if (how === "replace") return (text) => text.replace(pattern, by);
  if (how === "split") return (text) => text.split(pattern);
  return (text) => { pattern.lastIndex = 0; return pattern.test(text); };
}`) as (source: string, flags: string, how: "replace" | "split" | "test", by?: unknown) => Read;
const patterns = new Map<string, Read>();
const found = (pattern: unknown, how: "replace" | "split" | "test", by?: unknown): void => {
  // A sticky one is the copy that split makes of its own.
  if (pattern instanceof RegExp && !pattern.sticky && !patterns.has(`${pattern}`)) patterns.set(`${pattern}`, anew(pattern.source, pattern.flags, how, by));
};
String.prototype.replace = function (this: string, a: never, b: never): string {
  found(a, "replace", b);
  return original.replace.call(this, a, b);
};
String.prototype.split = function (this: string, a: never): string[] {
  found(a, "split");
  return original.split.call(this, a);
};
RegExp.prototype.test = function (this: RegExp, text: string): boolean {
  found(this, "test");
  return original.test.call(this, text);
};
RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
  found(this, "test");
  return original.exec.call(this, text);
};
/** Some patterns are tried only for a text that has one of their words or signs. This has them all, and nothing that goes. */
const EVERY_WORD = `authorization cookie passwd key bearer eyJ AKIA AIza - _ [ ] < > ? & # ; = : , " ' \\" \\u003d % %40 @tcp(h) @/a? @/a @h:12 Headers. is an invalid header URL that includes Failed to parse Referrer is not a valid HTTP PRIVATE KEY-----`;
try {
  for (const v of [EVERY_WORD, "x", "key=Ab123456789012 a@b", '"key":"Ab1234567890123"', "authorization: Bearer Ab123456789", "https://u:p@h/?key=Ab123456789&token=a1b2c3d4e5f6a1b2c3d4e5f6a1b2", "data:text/plain,x", "data:text/plain ; a=b,x", "see https://a.example/?u=me%40b.example", 'headers ["key", "Ab1234567890123"]']) {
    publicErrorText(v);
    publicErrorCode(v);
    for (const carryErrorText of [true, false]) publicNative({ note: v, url: v, error: v, code: v, signature: v, data: v, token: v, [v]: v, properties: { error: v, key: v }, errors: [{ name: "Error", message: v }] }, { carryErrorText });
  }
} finally {
  Object.assign(String.prototype, { replace: original.replace, split: original.split });
  Object.assign(RegExp.prototype, { test: original.test, exec: original.exec });
}

const PIECES = ["%3D", "%26", "token%3D", "%2526", "\\u003d", "a", "A1", "-", "_", ".", ":", "/", "\\", '"', "=", ",", "&", "@", " ", "\n", "\\n", '\\"', "[", "<", ">", "%40", "%3A%2F%2F", "key", "key=", 'key":"', "authorization:", "Bearer ", "cookie:", "sk-", "eyJ", "ya29.", "SG.", "1//0", "://", "Headers.", "-----BEGIN PRIVATE KEY-----"];
const FORMS: readonly (readonly [start: string, unit: string])[] = PIECES.flatMap((a) => PIECES.flatMap((b) => [["", a + b] as const, [a, b] as const]));
const text = ([start, unit]: readonly [string, string], length: number): string => start + unit.repeat(Math.ceil(length / unit.length));
/**
 * How long `read` takes for `v`, in milliseconds: the least of some runs after one that does not count. Another program
 * on the machine can only make a run longer, so from 20 ms on the processor's time stands in where it is less. Below
 * that it is of no use: on Linux it moves in steps of some milliseconds. From a tenth of a second on, one run is enough.
 */
const time = (read: Read, v: string): number => {
  const once = (): number => {
    const [cpu, clock] = [process.cpuUsage(), performance.now()];
    read(v);
    const took = performance.now() - clock;
    const { user, system } = process.cpuUsage(cpu);
    const used = (user + system) / 1000;
    return used >= 20 && used < took ? used : took;
  };
  const first = once();
  return first > 100 ? first : Math.min(once(), once(), once());
};
/**
 * Whether the time grows much faster than the length. Eight times the length takes a good pattern about eight times as
 * long and a slow one sixty times. It counts only for a time that nothing but the pattern can explain, a tenth of a
 * second for a good one's few milliseconds, and only when three of at most six measurements say so. What looks slow and
 * is quicker than that is measured again in a longer text, where a pause of the machine weighs nothing.
 *
 * On a busy machine a long run can also be slower for all its length than a short one. So the last word have two long
 * ones: twice the length takes a good pattern twice as long, and a slow one four times.
 */
const growsTooFast = (read: Read, form: readonly [string, string]): boolean => {
  const once = performance.now();
  read(text(form, 8_000));
  if (performance.now() - once < 0.5) return false; // the way out for nearly all of them
  const isSquare = (length: number): boolean => time(read, text(form, 2 * length)) > 2.9 * time(read, text(form, length));
  const isSlow = (short: number, long: number): boolean => {
    for (let slow = 0, tried = 1; tried <= 6; tried++) {
      const took = time(read, text(form, long));
      if (took > 100 && took > 24 * time(read, text(form, short)) && ++slow === 3) return isSquare(long) && isSquare(long); // two measurements, on purpose
      if (tried === 2 && slow === 0) return false;
    }
    return false;
  };
  const middle = time(read, text(form, 32_000));
  if (middle > 100) return isSlow(4_000, 32_000);
  return middle > 12 * time(read, text(form, 4_000)) && isSlow(32_000, 256_000);
};

const COUNT = 100;

/**
 * Only the clock can see whether a pattern goes back over a text again and again, and on a busy machine the clock says nothing. So
 * these run when asked for, `TIME_PATTERNS=1` with nothing else running: after a change to a pattern, and before each release.
 */
const isTimed = process.env["TIME_PATTERNS"] === "1";

it("the patterns of the source are all in the test by the clock", () => {
  // A pattern that none of the texts above reaches is not tested. With one more or one less: change the number, and
  // look whether a text for it is missing.
  expect(patterns.size).toBe(COUNT);
});

it("the patterns that read a text only once still take out all that they did", () => {
  for (const before of ["", "x-", "-", "a eyJ", "eyJa-", "\\n", "eyJabcdef "]) for (const end of ["", ".", ".sig_-1", " rest"]) expect(publicErrorText(`${before}eyJabcde.fghij${end}`)).not.toContain("fghij");
  for (const word of ["eyJabcdefgh", "-eyJ-eyJ-eyJabcdefgh", "eyJabcde.fghi", "x-eyJabcde.f.ghijkl"]) expect(publicErrorText(word)).toBe(word);
});

describe.runIf(isTimed)("a long text takes no longer than its length asks for", { timeout: 240_000 }, () => {
  it("finds a slow one", () => {
    // Work beside it can hide a slow pattern in one try, so here it has some. A good pattern gets only one: there it
    // can only be the other way round.
    const finds = (read: Read, form: readonly [string, string]): boolean => [1, 2, 3, 4, 5].some(() => growsTooFast(read, form));
    const released = /(?<=^|[^A-Za-z0-9_]|\\[nrt])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g;
    expect(finds(anew(released.source, "g", "replace", ""), ["", "eyJ-"])).toBe(true);
    expect(finds(anew("\\\\+[nr]|\\s", "", "split"), ["", "\\"])).toBe(true);
  });
  it.each([...patterns])("%s", (_, read) => {
    expect(FORMS.filter((form) => growsTooFast(read, form))).toEqual([]);
  });
  it.each<[string, (v: string) => unknown]>([
    ["publicErrorText", publicErrorText],
    ["publicErrorCode", publicErrorCode],
    ["publicNative, a text", (v) => publicNative({ note: v }, { carryErrorText: false })],
    ["publicNative, an address", (v) => publicNative({ url: `https://h/?a=${v}` }, { carryErrorText: false })],
    ["publicNative, a name", (v) => publicNative({ [v]: v }, { carryErrorText: true })],
  ])("%s as a whole", (_, read) => {
    for (const form of [["", "eyJ-"], ["", "-eyJ"], ["", "sk-eyJ"], ["x", "://"], ["@", "://"], ["", "a:a@"], ["key=a1", "\\"], ["key=a1\\n", "\\\\n"], ["", "cookie:"], ['"key":"', "\\"]] as const) expect(growsTooFast(read, form), form.join(" ")).toBe(false);
  });
});

describe("many long texts in one event", () => {
  it("only as many are read as one event may cost, and the others are left out", () => {
    /** Just under a million characters each. */
    const address = `data:text/plain;base64,${Buffer.from("a".repeat(740_000)).toString("base64")}`;
    const read = (count: number): { whole: number; spent: number } => {
      const limit = readLimit();
      const from = limit.left;
      const { u } = publicNative({ u: Array.from({ length: count }, () => address) }, { carryErrorText: false, limit }) as { u: string[] };
      return { whole: u.filter((one) => one === address).length, spent: from - limit.left };
    };
    expect(read(1)).toEqual({ whole: 1, spent: address.length });
    expect(read(20)).toEqual({ whole: 1, spent: address.length });
  });
});

describe.runIf(isTimed)("what reading a text costs", { timeout: 240_000 }, () => {
  /** The quickest of many: what is left when nothing else ran. */
  const quickest = (what: () => unknown): number => Math.min(...Array.from({ length: 25 }, () => {
    const from = performance.now();
    what();
    return performance.now() - from;
  }));
  it.each([["words", "the quick brown fox jumps over the lazy dog, again. ", 90], ["JSON", '{"name":"Ann","id":12345,"ok":true},', 30]])("%s: no more than so many times what it costs to parse it", (_, unit, times) => {
    const text = unit.repeat(20_000);
    const asJson = JSON.stringify({ text });
    // On Node 22: 52 and 17 when this was written, 101 and 37 before the patterns looked for a key's beginning first.
    expect(quickest(() => publicErrorText(text)) / quickest(() => JSON.parse(asJson))).toBeLessThan(times);
  });
});

/** The least processor time of five runs, in milliseconds: other programs don't count in it. Each run has a turn of its own, since core
 *  remembers a long text until the running code has ended. */
const best = async (what: () => unknown): Promise<number> => {
  let least = Infinity;
  for (let i = 0; i < 5; i++) {
    await new Promise((next) => setImmediate(next));
    const from = process.cpuUsage();
    what();
    const { user, system } = process.cpuUsage(from);
    least = Math.min(least, (user + system) / 1_000);
  }
  return least;
};


describe.runIf(isTimed)("an input with many answers", { timeout: 240_000 }, () => {
  it("is checked in a time that grows with their number", async () => {
    const send = (n: number): object => ({ protocol: "agjson", version: AGJSON_VERSION, threadId: "h", turnId: "t", kind: "send", inputId: "i", forInputId: "j", answers: Array.from({ length: n }, (_, i) => ({ askId: `a${i}`, status: "resolved" })) });
    const [few, many] = [send(4_000), send(32_000)];
    expect(checkAgInput(many).ok).toBe(true);
    // Eight times as many: twenty is room for a busy machine, and one pass for each answer took sixty times as long.
    expect(await best(() => checkAgInput(many))).toBeLessThan(20 * await best(() => checkAgInput(few)) + 20);
  });
});

describe.runIf(isTimed)("a text with a long run of one mark, and an address in it", { timeout: 240_000 }, () => {
  it.each([..." !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~\n", "|;", ",(", "a,", "a;", "a|", "@,", "a:", ":/", "a%3A", ",a:", "a.", "http:", "https:,"])("%j", async (unit) => {
    for (const first of ["me@b.example ", "https://a.example/?x=me@b.example"]) {
      const of = (n: number): string => first + unit.repeat(n);
      expect(await best(() => withoutLogins(of(64_000)))).toBeLessThan(20 * await best(() => withoutLogins(of(8_000))) + 40);
      expect(await best(() => addressWithoutLogin(of(64_000)))).toBeLessThan(20 * await best(() => addressWithoutLogin(of(8_000))) + 40);
    }
  });
});

describe.runIf(isTimed)("a question with many names that hold a login", { timeout: 240_000 }, () => {
  it("is read in a time that grows with their number", async () => {
    const ask = (n: number): object => ({ askId: "q", kind: "form", schema: { properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`a://u${i}@e`, i])) } });
    const [few, many] = [ask(2_000), ask(16_000)];
    for (const unit of ["://a:", ":%2F%2Fa:b@", "%25", "?&a=", "https%253A%252F%252Fa%253Ab%2540c&", "https%3A%2F%2Fa.example%2F&", "//a:", "x%40 ", "/a@b ", "a://b:c ", "a://b c:d@e "]) {
      const of = (n: number): object => ({ askId: "q", kind: "url", url: `https://a.example/?${unit.repeat(n)}@%40`, metadata: { at: `https://a.example/?${unit.repeat(n)}@%40`, text: `see ${unit.repeat(n)}@%40` } });
      expect(await best(() => publicAsk(of(64_000))), unit).toBeLessThan(20 * await best(() => publicAsk(of(8_000))) + 40);
    }
    expect(Object.keys((publicAsk(many) as { schema: { properties: object } }).schema.properties)).toHaveLength(16_000);
    // Eight times as many. Counting from two for each name took sixty times as long.
    expect(await best(() => publicAsk(many))).toBeLessThan(20 * await best(() => publicAsk(few)) + 20);
  });
});
