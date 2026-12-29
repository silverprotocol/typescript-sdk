/**
 * A failure event can spell its message `errorMessage` or `error_message`. A
 * later copy of either, in a tool result's `error`, is replaced.
 */
import { describe, expect, it } from "vitest";
import { JsonValue, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ONE = "Failed at https://one.test/?key=first";
const TWO = "Failed at https://two.test/?key=second";
const copy = (id: string, error: string): Obj => ({ invocationId: "inv-1", author: "a", content: { role: "user", parts: [{ functionResponse: { id, name: "ask", response: { error } } }] } });
function wire(failure: Obj, ...copies: string[]): string {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
  const natives = [{ invocationId: "inv-1", author: "remote", ...failure }, ...copies.map((text, i) => copy(`c${i}`, text))];
  return JSON.stringify([...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()]);
}

describe("createAdkNormalizer — copies of a failure's message, in either spelling", () => {
  it("are replaced when the event holds both spellings with different texts", () => {
    for (const code of [{}, { errorCode: "A2A_CLIENT_ERROR" }, { error_code: "A2A_CLIENT_ERROR" }] as Obj[]) {
      const out = wire({ ...code, errorMessage: ONE, error_message: TWO }, ONE, TWO);
      expect(out, JSON.stringify(code)).not.toContain("key=first");
      expect(out, JSON.stringify(code)).not.toContain("key=second");
    }
  });

  it("also when the event itself has no invocation id, and is carried unparsed", () => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
    const out = JSON.stringify([{ author: "remote", errorMessage: ONE, error_message: TWO }, copy("c1", ONE), copy("c2", TWO)].flatMap((e) => n.push(toJsonValue(e))));
    expect(out).not.toContain("key=first");
    expect(out).not.toContain("key=second");
  });

  it("are replaced when one spelling is empty, null or no string", () => {
    for (const other of ["", null, 5] as JsonValue[]) {
      expect(wire({ errorMessage: other, error_message: TWO }, TWO), JSON.stringify(other)).not.toContain("key=second");
      expect(wire({ errorMessage: ONE, error_message: other }, ONE), JSON.stringify(other)).not.toContain("key=first");
    }
  });

  it("a tool's own failure has the fixed text of a tool, not the statement of another", () => {
    expect(wire({ errorMessage: ONE }, TWO)).toContain("The tool call failed. Details are not shown.");
  });

  it("are replaced at any depth of an output, and in a function response, whatever the text's length", () => {
    for (const text of ["x?key=second", TWO, `${TWO}${"-".repeat(500)}`]) {
      const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
      const natives: Obj[] = [
        { invocationId: "inv-1", author: "remote", errorMessage: text },
        { invocationId: "inv-1", author: "remote", output: { a: [{ b: { error: text } }] } },
        copy("c1", text),
        { invocationId: "inv-1", author: "a", content: { role: "user", parts: [{ function_response: { id: "c2", name: "ask", response: { error: text } } }] } },
      ];
      expect(JSON.stringify([...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()])).not.toContain("key=second");
    }
  });
});

describe("createAdkNormalizer — the code that decides about a failure's message", () => {
  const event = (extra: Obj): Obj => ({ ...extra, errorMessage: TWO });

  it("of an event the facet maps it is errorCode alone: a code in Python's spelling does not let a later copy through", () => {
    expect(wire(event({ error_code: "UNAVAILABLE" }), TWO)).not.toContain("key=second");
    expect(wire(event({ errorCode: "\u3164", error_code: "UNAVAILABLE" }), TWO)).not.toContain("key=second");
    expect(wire(event({ errorCode: "UNAVAILABLE" }), TWO)).not.toContain("key=second");
    expect(wire(event({ errorCode: "UNAVAILABLE" }), TWO)).toContain('"message":"The request failed. Details are not shown."');
  });

  it("of a native carried unparsed it is a code in either spelling", () => {
    for (const code of [{ errorCode: "UNAVAILABLE" }, { error_code: "UNAVAILABLE" }] as Obj[]) {
      const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
      expect(JSON.stringify([event(code), copy("c1", TWO)].flatMap((e) => n.push(toJsonValue(e))))).toContain('"errorMessage":"The request failed. Details are not shown."');
    }
  });
});

describe("createAdkNormalizer — a failure whose message is only in Python's spelling", () => {
  it("leaves a block with the fixed statement", () => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
    const out = n.push(toJsonValue({ invocationId: "inv-1", author: "remote", error_message: TWO }));
    expect(out.flatMap((e) => (e.type === "content.block" ? [e.block] : []))).toEqual([
      { type: "provider-raw", vendor: "google", raw: { error_message: "ADK reported an error message without an error code. The message is left out." } },
    ]);
  });

  it("adds nothing beside errorMessage, which already has its place", () => {
    const events = (failure: Obj): unknown[] => createAdkNormalizer({ carryOriginal: true, invokeId: "adk" }).push(toJsonValue({ invocationId: "inv-1", author: "remote", ...failure }));
    for (const code of [{}, { errorCode: "UNAVAILABLE" }] as Obj[]) expect(events({ ...code, errorMessage: ONE, error_message: TWO })).toEqual(events({ ...code, errorMessage: ONE }));
  });
});

describe("createAdkNormalizer — an Interactions close repeated with another withheld message", () => {
  const closing = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "a", interactionId: "int-1", partial: false, turnComplete: true, ...extra });
  const ends = (...natives: Obj[]): number => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
    return [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()].filter((e) => /^turn\.(done|error|abort)$/.test(e.type)).length;
  };

  it("is the same close: only what is emitted is compared", () => {
    expect(ends(closing({ errorMessage: ONE }), closing({ errorMessage: TWO }))).toBe(1);
    expect(ends(closing({ errorCode: "A2A_CLIENT_ERROR", errorMessage: ONE }), closing({ errorCode: "A2A_CLIENT_ERROR", errorMessage: TWO }))).toBe(1);
  });

  it("is another close when what is emitted differs", () => {
    expect(ends(closing({ errorMessage: ONE }), closing({ errorMessage: ONE, modelVersion: "m2" }))).toBe(2);
  });
});
