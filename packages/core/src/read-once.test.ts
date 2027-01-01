import { describe, expect, it } from "vitest";
import { addressWithoutLogin, withoutLogin } from "./address-login.js";
import { publicErrorText } from "./error-text.js";
import { readOnce } from "./read-once.js";

describe("readOnce", () => {
  const counted = (): { read: (text: string) => string; times: () => number } => {
    let times = 0;
    return { read: readOnce((text) => `${++times}:${text.length}`), times: () => times };
  };
  const long = "a".repeat(1_000);
  it("reads a long text once, and another one by itself", () => {
    const { read, times } = counted();
    expect([read(long), read(long), read(`${long}b`), read(long)]).toEqual(["1:1000", "1:1000", "2:1001", "1:1000"]);
    expect(times()).toBe(2);
  });
  it("reads a short text each time", () => {
    const { read, times } = counted();
    read("a");
    read("a");
    expect(times()).toBe(2);
  });
  it("keeps nothing when the running code has ended", async () => {
    const { read, times } = counted();
    read(long);
    await Promise.resolve();
    read(long);
    expect(times()).toBe(2);
  });
  it("keeps no more than eight million signs, and the last text in any case", () => {
    const { read, times } = counted();
    const [a, b, c] = ["a", "b", "c"].map((sign) => sign.repeat(3_500_000)) as [string, string, string];
    for (const text of [a, b, a, b]) read(text);
    expect(times()).toBe(2);
    read(c); // no room for a third, so the first two are gone
    read(c);
    expect(times()).toBe(3);
    read(a);
    expect(times()).toBe(4);
    const longer = "d".repeat(9_000_000);
    read(longer);
    read(longer);
    expect(times()).toBe(5);
  });
  it("reads each time where the engine has no way to forget", () => {
    const { queueMicrotask: native } = globalThis;
    const { read, times } = counted();
    try {
      Reflect.deleteProperty(globalThis, "queueMicrotask");
      read(long);
      read(long);
    } finally {
      globalThis.queueMicrotask = native;
    }
    expect(times()).toBe(2);
  });
  it("never gives the answer of another way to read", () => {
    // Read as an address this has a login. As a sign-in link, and in a text, it carries something of the app's own.
    const link = (n: number): string => `https://a.example/?state=chat-1:me@b.example&x=${"a".repeat(1_000 + n)}`;
    const ways: ReadonlyArray<readonly [(text: string) => string, (text: string) => string]> = [
      [(text) => addressWithoutLogin(text), () => "[removed]"],
      [(text) => addressWithoutLogin(text, { signIn: true }), (text) => text],
      [(text) => withoutLogin(text), (text) => text],
      [(text) => withoutLogin(text, () => ""), (text) => text],
    ];
    for (const [n, order] of [[0, 1, 2, 3], [3, 2, 1, 0]].entries()) for (const k of [...order, ...order]) expect(ways[k]![0](link(n))).toBe(ways[k]![1](link(n)));
  });
  it("gives the same text for a failure that is read twice", () => {
    const text = `password: ${"ab12".repeat(3)} ${"word ".repeat(300)}`;
    expect(publicErrorText(text)).toBe(publicErrorText(text));
    expect(publicErrorText(text)).not.toContain("ab12");
  });
});
