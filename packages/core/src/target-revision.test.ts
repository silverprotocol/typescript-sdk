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
    expect((e as UnsupportedRevisionError).requested).toBe(typeof v === "string" ? v : v === null ? "null" : typeof v);
    expect((e as UnsupportedRevisionError).accepted).toBe(LIST);
    expect((e as Error).message).toContain("It accepts: 1.0.0-rc.9, 1.0.0-draft.8");
  });
  it("of a long value the error keeps the beginning only, in the message and in the field", () => {
    const long = `${"x".repeat(80)}SECRET${"x".repeat(10_000)}`;
    expect(() => checkTargetRevision(long, LIST)).toThrow(/^(?!.*SECRET).{0,250}$/);
    expect(() => checkTargetRevision(long, LIST)).toThrow(expect.objectContaining({ requested: `${"x".repeat(80)}…` }) as Error);
  });
  it("the cut of a long string leaves no half emoji", () => {
    for (const before of [78, 79, 80]) {
      const asked = `${"x".repeat(before)}${"😀".repeat(50)}`;
      expect(() => checkTargetRevision(asked, LIST)).toThrow(expect.objectContaining({ requested: expect.not.stringMatching(/[\ud800-\udbff](?![\udc00-\udfff])/) as string }) as Error);
    }
  });
});
