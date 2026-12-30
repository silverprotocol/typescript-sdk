/** The work of reading an address grows with its length, not with the square of it, whatever mark it repeats. */
import { describe, expect, it } from "vitest";
import { addressWithoutLogin, withoutLogins } from "./address-login.js";

const MARKS = [...` !"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~\n`, "|;", ",(", "a,", "a;", "a|", "@,", "a:", ":/", "a%3A", ",a:", "a.", "http:", "https:,"];
/** An address again and again inside another one, which is what `URL` has to read. */
const PARTS = ["&a", "&https://b", "&u=https://b", ";https://b", " https://b", "/https://b", "%26https%3A%2F%2Fb"];
const FIRST = ["me@b.example ", "https://a.example/?x=me@b.example"];
const READS = [withoutLogins, addressWithoutLogin];

/** The characters handed to `URL`: a count, so that a slow machine changes nothing. */
function workOf(run: () => unknown): number {
  const native = globalThis.URL;
  let work = 0;
  globalThis.URL = class extends native {
    constructor(address: string | URL, base?: string | URL) {
      work += String(address).length;
      super(address, base);
    }
    static override canParse(address: string | URL, base?: string | URL): boolean {
      work += String(address).length;
      return native.canParse(String(address), base === undefined ? undefined : String(base));
    }
  };
  try {
    run();
  } finally {
    globalThis.URL = native;
  }
  return work;
}

describe("a text with a long run of one mark or part, and an address in it", () => {
  it.each([...MARKS, ...PARTS])("%j", (mark) => {
    for (const first of FIRST)
      for (const read of READS) {
        const text = first + mark.repeat(2_000);
        expect(workOf(() => read(text)) / text.length, first).toBeLessThan(40);
      }
  });
  it("is read at all", () => {
    for (const part of PARTS) for (const read of READS) expect(workOf(() => read(FIRST[1] + part.repeat(100))), part).toBeGreaterThan(100);
  });
});

/** A search pattern that goes back over a text again and again is no work that can be counted. This measures time, so it runs only
 *  when asked for: `TIME_PATTERNS=1`, with nothing else running. Do so after a change to a pattern in `address-login.ts`. */
describe.runIf(process.env["TIME_PATTERNS"] === "1")("the patterns, in processor time", { timeout: 240_000 }, () => {
  const best = (run: () => unknown): number =>
    Math.min(...Array.from({ length: 3 }, () => {
      const from = process.cpuUsage();
      run();
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    }));
  it.each(MARKS)("%j", (mark) => {
    for (const first of FIRST)
      for (const read of READS) {
        const time = (n: number): number => best(() => read(first + mark.repeat(n)));
        expect(time(64_000), first).toBeLessThan(20 * time(8_000) + 40); // eight times as long
      }
  });
});
