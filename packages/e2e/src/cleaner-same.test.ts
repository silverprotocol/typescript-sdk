/**
 * The cleaner finds all that an earlier one found, which is kept here to compare: the same in every text of every recording, and
 * no key that the earlier one took out of a text put together at random. It may take out more.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publicErrorText } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { publicErrorText as before } from "./cleaner-before.js";

const KEYS = [`sk-proj-${"a1B2".repeat(9)}`, `ghp_${"A1b2".repeat(9)}`, `github_pat_${"A1b2".repeat(9)}`, `AKIA${"ABCD2345".repeat(2)}`, `AIza${"Sy1-".repeat(8)}`, `ya29.${"a1B2".repeat(5)}`, `1//0${"a1B2".repeat(6)}`, `SG.${"a1B2".repeat(4)}.${"c3D4".repeat(4)}`, `eyJ${"a1B2".repeat(6)}.eyJ${"c3D4".repeat(6)}.${"e5F6".repeat(6)}`, `xoxb-${"1234-".repeat(5)}abc`, "Bearer abc123def456ghi789", "basic dXNlcjpwYXNzd29yZDEyMw=="];
const PIECES = [...KEYS, "eyJ", "sk-", "SG.", "Bearer", "BASIC", "ya29", "AKIA", "1//0", "password", "api_key", "authorization", "token", "=", ":", " ", "\"", "'", "\\n", "\\u003d", "\\x3d", "%3D", "%253D", "%20", "?", "&", "/", "https://h.test/", "\n", "\x1b[31m", "\\u001b[0m", "x", "Ä", "9", "_", "-", ".", "[removed]", "a long word"];

/** The same numbers on every run. */
function numbers(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648;
  };
}
const filesIn = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".json")).map((f) => join(dir, f));
function textsIn(v: unknown, into: Set<string>): void {
  if (typeof v === "string") into.add(v);
  else if (Array.isArray(v)) for (const x of v) textsIn(x, into);
  else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) {
    into.add(k);
    textsIn(x, into);
  }
}
const differs = (texts: Iterable<string>): string[] => [...texts].filter((t) => publicErrorText(t) !== before(t));

/** The texts that show a key which the earlier one took out. */
const showsAgain = (texts: Iterable<string>, clean = publicErrorText): string[] =>
  [...texts].filter((t) => {
    const [now, then] = [clean(t), before(t)];
    return now !== then && KEYS.some((key) => now.split(key).length > then.split(key).length);
  });

describe("the cleaner finds what the one before it found", { timeout: 300_000 }, () => {
  it("in every text of every recording, and in each file as a whole", () => {
    const texts = new Set<string>();
    for (const file of ["corpus", "fixtures"].flatMap((d) => filesIn(join(import.meta.dirname, "..", d)))) {
      const whole = readFileSync(file, "utf8");
      if (whole.length < 300_000) texts.add(whole);
      textsIn(JSON.parse(whole), texts);
    }
    expect(texts.size).toBeGreaterThan(5_000);
    expect(differs(texts)).toEqual([]);
  });
  it("in texts put together at random", () => {
    const next = numbers(7);
    const texts = Array.from({ length: 60_000 }, () => Array.from({ length: 1 + Math.floor(next() * 9) }, () => PIECES[Math.floor(next() * PIECES.length)]).join(""));
    expect(showsAgain(texts)).toEqual([]);
    // They are texts in which there is something to find, and in which there is not.
    const found = texts.filter((t) => before(t) !== t).length;
    expect(found).toBeGreaterThan(5_000);
    expect(texts.length - found).toBeGreaterThan(5_000);
  });
  it("in each key behind each piece, before each piece, and cut off", () => {
    const texts = KEYS.flatMap((key) => PIECES.flatMap((piece) => [`${piece}${key}`, `${key}${piece}`, `a${piece}${key}${piece}b`, ...[3, 5, 9, 20].map((n) => `${piece}${key.slice(0, n)}${piece}${key.slice(n)}`)]));
    expect(showsAgain(texts)).toEqual([]);
  });
  it("control: one pattern less is seen", () => {
    const worse = (t: string): string => (t.includes("ya29") ? t : publicErrorText(t));
    expect(showsAgain(KEYS, worse)).toEqual([KEYS[5]]);
  });
});
