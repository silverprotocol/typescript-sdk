/** An address is read in one way: with `new URL()`, and with no other question to `URL` beside it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { addressWithoutLogin, withoutLogin } from "./address-login.js";
import { asUrl, isAddress } from "./as-url.js";
import { publicErrorText } from "./error-text.js";
import { publicAsk } from "./public-ask.js";

const secret = ["Mango", "7x2"].join("");
const WITH_LOGIN = [
  `https://me:${secret}@a.example/x`,
  `https://a.example/?to=https%3A%2F%2Fme%3A${secret}%40b.example%2F`,
  `//me:${secret}@a.example/x`,
  `https://me:${secret} 2@a.example/x`,
  `postgres://me:${secret}@a.example/x`,
];
const WITHOUT = ["https://a.example/x?mail=me@b.example", "https://a.example/x", "ask me@a.example", "x", "https://a.example/#me@b.example"];
const WAYS: Readonly<Record<string, (text: string) => unknown>> = {
  addressWithoutLogin: (text) => addressWithoutLogin(text),
  "addressWithoutLogin, sign-in": (text) => addressWithoutLogin(text, { signIn: true }),
  withoutLogin: (text) => withoutLogin(`see ${text}`),
  publicErrorText: (text) => publicErrorText(`It failed: ${text}`),
  "publicAsk, url": (text) => publicAsk({ askId: "q", kind: "url", url: text, message: `Open ${text} now` }),
  "publicAsk, sign-in": (text) => publicAsk({ askId: "q", kind: "auth", authConfig: { authorizationUrl: text, tokenUrl: text } }),
};
const read = (way: (text: string) => unknown): string[] => [...WITH_LOGIN, ...WITHOUT].map((text) => JSON.stringify(way(text)));

afterEach(() => void vi.restoreAllMocks());

describe.each(Object.entries(WAYS))("%s", (_, way) => {
  it("lets no login out", () => {
    for (const text of WITH_LOGIN) expect(JSON.stringify(way(text)), text).not.toContain(secret);
  });
  it.each([true, false])("rests on new URL() alone: URL.canParse says %s", (says) => {
    const before = read(way);
    vi.spyOn(URL, "canParse").mockReturnValue(says);
    expect(read(way)).toEqual(before);
  });
});

it("knows an address", () => {
  expect(["https://a.example/x", "mailto:me@a.example", "x", "//a.example", ""].map(isAddress)).toEqual([true, true, false, false, false]);
  expect(asUrl("//a.example/x", "https://b.example")?.href).toBe("https://a.example/x");
});
