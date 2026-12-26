import { describe, expect, it } from "vitest";
import { checkTargetRevision, UnsupportedRevisionError } from "./target-revision.js";

describe("checkTargetRevision", () => {
  const LIST = ["1.0.0-rc.9", "1.0.0-draft.8"];
  it("nothing asked for is no request", () => expect(checkTargetRevision(undefined, LIST)).toBeUndefined());
  it.each(LIST)("%s is on the list", (v) => expect(checkTargetRevision(v, LIST)).toBe(v));
  it.each([" 1.0.0-draft.8", "1.0.0-draft.8 ", "1.0.0-DRAFT.8", "1.0.0-draft.7", "1.0", "1", "2.0.0", "", "latest", null, 1, true, {}, ["1.0.0-draft.8"], new String("1.0.0-draft.8")])("%j is refused, with what was asked for and the list", (v) => {
    let e: unknown;
    try {
      checkTargetRevision(v, LIST);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(UnsupportedRevisionError);
    expect((e as UnsupportedRevisionError).requested).toBe(v);
    expect((e as UnsupportedRevisionError).accepted).toBe(LIST);
    expect((e as Error).message).toContain("It accepts: 1.0.0-rc.9, 1.0.0-draft.8");
  });
  it("a long value does not fill the message", () => expect(() => checkTargetRevision("x".repeat(10_000), LIST)).toThrow(/^.{0,250}$/));
});
