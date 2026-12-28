import { describe, expect, it } from "vitest";
import { publicErrorCode, publicErrorText } from "./error-text.js";
import { publicNative } from "./public-native.js";

/**
 * Every pattern of the cleaning functions reads a text of twice the length in about twice the time. A pattern that
 * starts again at each place of a long word, and reads to its end each time, stops a server for seconds.
 *
 * The patterns are not listed here. They are collected while the functions work, so a new one is tested as well.
 */
const original = { replace: String.prototype.replace, split: String.prototype.split, test: RegExp.prototype.test, exec: RegExp.prototype.exec };
type Read = (text: string) => unknown;
const patterns = new Map<string, Read>();
const found = (pattern: unknown, read: Read): void => {
  // A sticky one is the copy that split makes of its own.
  if (pattern instanceof RegExp && !pattern.sticky && !patterns.has(`${pattern}`)) patterns.set(`${pattern}`, read);
};
String.prototype.replace = function (this: string, a: never, b: never): string {
  found(a, (text) => original.replace.call(text, a, b));
  return original.replace.call(this, a, b);
};
String.prototype.split = function (this: string, a: never): string[] {
  found(a, (text) => original.split.call(text, a));
  return original.split.call(this, a);
};
RegExp.prototype.test = function (this: RegExp, text: string): boolean {
  found(this, (v) => original.test.call(this, v));
  return original.test.call(this, text);
};
RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
  found(this, (v) => original.exec.call(this, v));
  return original.exec.call(this, text);
};
try {
  for (const v of ["x", "key=Ab123456789012 a@b", '"key":"Ab1234567890123"', "authorization: Bearer Ab123456789", "https://u:p@h/?key=Ab123456789&token=a1b2c3d4e5f6a1b2c3d4e5f6a1b2", "data:text/plain,x", 'headers ["key", "Ab1234567890123"]']) {
    publicErrorText(v);
    publicErrorCode(v);
    for (const carryErrorText of [true, false]) publicNative({ note: v, url: v, error: v, code: v, signature: v, data: v, token: v, [v]: v, properties: { error: v, key: v }, errors: [{ name: "Error", message: v }] }, { carryErrorText });
  }
} finally {
  Object.assign(String.prototype, { replace: original.replace, split: original.split });
  Object.assign(RegExp.prototype, { test: original.test, exec: original.exec });
}

const PIECES = ["a", "A1", "-", "_", ".", ":", "/", "\\", '"', "=", ",", "&", "@", " ", "\n", "\\n", '\\"', "[", "<", ">", "%40", "%3A%2F%2F", "key", "key=", 'key":"', "authorization:", "Bearer ", "cookie:", "sk-", "eyJ", "ya29.", "SG.", "1//0", "://", "Headers.", "-----BEGIN PRIVATE KEY-----"];
const FORMS: readonly (readonly [start: string, unit: string])[] = PIECES.flatMap((a) => PIECES.flatMap((b) => [["", a + b] as const, [a, b] as const]));
const text = ([start, unit]: readonly [string, string], length: number): string => start + unit.repeat(Math.ceil(length / unit.length));
/** The processor's time, not the clock's: other programs on the machine do not count. In milliseconds, the least of some runs. */
const used = ((process as { threadCpuUsage?: typeof process.cpuUsage }).threadCpuUsage ?? process.cpuUsage).bind(process);
const time = (read: Read, v: string, runs: number): number =>
  Math.min(...Array.from({ length: runs }, () => { const from = used(); read(v); const { user, system } = used(from); return (user + system) / 1000; }));
/** Whether eight times the length takes far more than eight times as long. */
const growsTooFast = (read: Read, form: readonly [string, string]): boolean => {
  if (time(read, text(form, 2_000), 1) < 0.3 || time(read, text(form, 4_000), 3) < 0.5) return false; // too short to matter
  return [1, 2].every(() => time(read, text(form, 32_000), 2) > 24 * time(read, text(form, 4_000), 4));
};

describe("a long text takes no longer than its length asks for", () => {
  it("collects the patterns, and finds a slow one", () => {
    expect(patterns.size).toBeGreaterThan(30);
    const released = /(?<=^|[^A-Za-z0-9_]|\\[nrt])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g;
    expect(growsTooFast((v) => v.replace(released, ""), ["", "eyJ-"])).toBe(true);
    expect(growsTooFast((v) => v.split(/\\+[nr]|\s/), ["", "\\"])).toBe(true);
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
  it("still takes out all that it did", () => {
    for (const before of ["", "x-", "-", "a eyJ", "eyJa-", "\\n", "eyJabcdef "]) for (const end of ["", ".", ".sig_-1", " rest"]) expect(publicErrorText(`${before}eyJabcde.fghij${end}`)).not.toContain("fghij");
    for (const word of ["eyJabcdefgh", "-eyJ-eyJ-eyJabcdefgh", "eyJabcde.fghi", "x-eyJabcde.f.ghijkl"]) expect(publicErrorText(word)).toBe(word);
  });
});
