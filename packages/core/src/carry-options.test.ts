import { describe, expect, it } from "vitest";
import { CARRY_OPTIONS, type CarryOptions, checkCarryOptions } from "./carry-options.js";
import { UnsupportedOptionError } from "./failure.js";

const refusal = (options: object): UnsupportedOptionError => {
  try {
    checkCarryOptions(options);
  } catch (e) {
    if (e instanceof UnsupportedOptionError) return e;
  }
  throw new Error("not refused");
};

describe("checkCarryOptions", () => {
  it("every option is off unless it is true", () => {
    const off = Object.fromEntries(CARRY_OPTIONS.map((name) => [name, false]));
    expect(checkCarryOptions(undefined)).toEqual(off);
    expect(checkCarryOptions({})).toEqual(off);
    expect(checkCarryOptions({ carryCost: undefined, carryToolList: false })).toEqual(off);
  });
  it.each(CARRY_OPTIONS)("%s: on by itself, and refused with another value", (name) => {
    const on = checkCarryOptions({ [name]: true });
    expect(CARRY_OPTIONS.filter((one) => on[one])).toEqual([name]);
    for (const value of ["true", "false", "", 0, 1, null, {}, [], NaN]) {
      expect(refusal({ [name]: value })).toMatchObject({ name: "UnsupportedOptionError", option: name, accepted: "true or false" });
    }
  });
  it.each(["carryCosts", "carrycost", "CarryCost", "caryCost", "carriesCost", "carry", "carryErrortext", "carry_cost", "carrOriginal", "curryOriginal", "crryCost", "acrryToolList"])("%s: a misspelt name is refused, whatever its value", (name) => {
    for (const value of [true, false, undefined]) expect(refusal({ [name]: value }).option).toBe(name);
  });
  it("other options are not looked at, also those of an object with a class", () => {
    class Settings {
      carryDiagnostics = true;
      threadId = "t";
    }
    expect(checkCarryOptions(new Settings()).carryDiagnostics).toBe(true);
    expect(checkCarryOptions({ threadId: 3, invokeId: null, car: "red", target: "x" }).carryOriginal).toBe(false);
    expect(checkCarryOptions(Object.create({ carryCost: true }) as object).carryCost).toBe(true);
  });
  it("what a library puts on every object turns nothing on", () => {
    Object.defineProperty(Object.prototype, "carryErrorText", { value: true, configurable: true });
    try {
      expect(checkCarryOptions({}).carryErrorText).toBe(false);
      expect(checkCarryOptions({ carryErrorText: true }).carryErrorText).toBe(true);
    } finally {
      delete (Object.prototype as { carryErrorText?: unknown }).carryErrorText;
    }
  });
  it("a refusal repeats neither the value nor all of a long name", () => {
    expect(refusal({ carryCost: "sk-FAKE" }).message).not.toContain("FAKE");
    expect(refusal({ [`carry${"x".repeat(5000)}`]: true }).message.length).toBeLessThan(400);
  });
  it("the type fits what an app writes", () => {
    const options: CarryOptions & { threadId?: string } = { carryCost: true, threadId: "t" };
    expect(checkCarryOptions(options).carryCost).toBe(true);
  });
});
