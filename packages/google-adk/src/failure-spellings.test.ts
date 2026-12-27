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
  const n = createAdkNormalizer({ invokeId: "adk" });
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
    const n = createAdkNormalizer({ invokeId: "adk" });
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

  it("a text no failure reported is carried, without its key", () => {
    expect(wire({ errorMessage: ONE }, TWO)).toContain("key=[removed]");
  });
});
