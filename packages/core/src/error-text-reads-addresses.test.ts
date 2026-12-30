/** The text of a failure and an address in a native go through the same reader as those of a sign-in. Without it nothing else here
 *  would turn red, so this looks at the way itself. */
import { expect, it, vi } from "vitest";

const read = vi.hoisted(() => [] as string[]);
vi.mock("./address-login.js", async (original) => ({
  ...(await original<typeof import("./address-login.js")>()),
  withoutLogin: (text: string) => {
    read.push(text);
    return text.replace("b.example", "was-read.example");
  },
}));
const { failureOf } = await import("./failure.js");
const { publicErrorObject, publicErrorText } = await import("./error-text.js");
const { publicNative } = await import("./public-native.js");

const TEXT = "could not reach https://a.example/x, ask me@b.example";
it.each<[string, () => unknown]>([
  ["publicErrorText", () => publicErrorText(TEXT)],
  ["publicErrorObject", () => publicErrorObject({ message: TEXT })],
  ["failureOf", () => failureOf("tool", { text: TEXT }, true)],
  ["publicNative, a text", () => publicNative({ note: TEXT }, { carryErrorText: true })],
  ["publicNative, an address", () => publicNative({ url: "https://a.example/?u=me@b.example" }, { carryErrorText: true })],
])("%s", (_, run) => {
  read.length = 0;
  expect(JSON.stringify(run())).toContain("was-read.example");
  expect(read.length).toBeGreaterThan(0);
});
