/** The work of reading an address grows with its length, not with the square of it, whatever mark it repeats. */
import { describe, expect, it, vi } from "vitest";
import { addressWithoutLogin, withoutLogin, withoutLogins } from "./address-login.js";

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
  it("many of one mark after an address are read in a straight line", () => {
    const text = `https://m${"\\".repeat(200_000)} x@b.example`;
    const start = performance.now();
    withoutLogins(text);
    expect(performance.now() - start).toBeLessThan(3_000);
  });
  it("is read at all", () => {
    for (const part of PARTS) for (const read of READS) expect(workOf(() => read(FIRST[1] + part.repeat(100))), part).toBeGreaterThan(20);
  });
});

/** A search pattern that goes back over a text again and again is no work that can be counted. This measures time, so it runs only
 *  when asked for: `TIME_PATTERNS=1`, with nothing else running. Do so after a change to a pattern in `address-login.ts`. */
describe.runIf(process.env["TIME_PATTERNS"] === "1")("the patterns, in processor time", { timeout: 240_000 }, () => {
  // Each run has a turn of its own, since a long text is remembered until the running code has ended.
  const best = async (run: () => unknown): Promise<number> => {
    let least = Infinity;
    for (let i = 0; i < 3; i++) {
      await new Promise((next) => setImmediate(next));
      const from = process.cpuUsage();
      run();
      const { user, system } = process.cpuUsage(from);
      least = Math.min(least, (user + system) / 1000);
    }
    return least;
  };
  it.each(MARKS)("%j", async (mark) => {
    for (const first of FIRST)
      for (const read of READS) {
        const time = (n: number): Promise<number> => best(() => read(first + mark.repeat(n)));
        expect(await time(64_000), first).toBeLessThan(20 * (await time(8_000)) + 40); // eight times as long
      }
  });
});

describe("a sign-in link that an app builds itself", () => {
  const e = encodeURIComponent;
  const NAMES = ["state", "nonce", "login_hint", "RelayState", "acr_values", "audience", "resource"];
  it.each(["chat-1:me@a.example", "42:me@mail.a.example", "app:chat-1:me@a.example"])("keeps the app's own %s", (own) => {
    for (const name of NAMES)
      for (const at of [`https://login.example/auth?client_id=x&${name}=${own}`, `https://login.example/auth?${name}=${e(own)}&scope=openid`, `https://login.example/auth?${name}=${e(e(own))}`, `https://login.example/auth#${name}=${e(own)}`, `https://login.example/auth?redirect_uri=${e(`https://b.example/cb?${name}=${e(own)}`)}`])
      {
        expect(addressWithoutLogin(at, { signIn: true })).toBe(at);
        expect(addressWithoutLogin(at)).toBe("[removed]"); // only in the link that a person opens
      }
  });
  it.each(NAMES)("goes with a login in it, also in %s", (name) => {
    for (const at of [`https://login.example/auth?${name}=${e("https://me:secret@b.example")}`, `https://me:secret@login.example/auth?${name}=${e("chat-1:me@a.example")}`, `https://login.example/auth?${name}=${e("me:secret@b.example/x?u=me@c.example")}`]) expect(addressWithoutLogin(at, { signIn: true })).toBe("[removed]");
  });
});

it.each([true, false])("an address is read in one way alone (%s)", (says) => {
  const logins = ["https://me:PLANTED@a.example/x", "https://a.example/?to=https%3A%2F%2Fme%3APLANTED%40b.example%2F", "//me:PLANTED@a.example/x", "https://me:PLANTED 2@a.example/x", "postgres://me:PLANTED@a.example/x"];
  const read = (): string[] => [...logins, "https://a.example/x?mail=me@b.example", "ask me@a.example"].flatMap((text) => [addressWithoutLogin(text), addressWithoutLogin(text, { signIn: true }), withoutLogin(`see ${text}`)]);
  const right = read();
  expect(right.filter((text) => text.includes("PLANTED"))).toEqual([]);
  const spy = vi.spyOn(URL, "canParse").mockReturnValue(says);
  try {
    expect(read()).toEqual(right);
  } finally {
    spy.mockRestore();
  }
});
