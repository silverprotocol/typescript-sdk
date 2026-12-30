import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "./agjson.js";
import { approvalAskId, sha256, sortedJson } from "./ask-id.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const byNode = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

describe("sha256", () => {
  it("is Node's at the ends of a block, and one byte beside", () => {
    for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 1000]) expect(sha256(new Uint8Array(length).fill(97)), `${length}`).toBe(byNode(new Uint8Array(length).fill(97)));
  });
  it("is Node's for every length up to four blocks, and for every byte", () => {
    for (let length = 0; length <= 256; length++) {
      const data = Uint8Array.from({ length }, (_, i) => (i * 7 + length) & 255);
      expect(sha256(data)).toBe(byNode(data));
    }
  });
  it("is Node's for text outside ASCII, and for a long one", () => {
    for (const text of ["ä€𝄞", "日本語".repeat(40), "x".repeat(1_000_003)]) expect(sha256(bytes(text))).toBe(byNode(bytes(text)));
  });
  it("is the standard's own example", () => expect(sha256(bytes("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
});

describe("sortedJson", () => {
  it("sorts the members at every depth by their UTF-16 units, and writes no blanks", () => {
    expect(sortedJson({ b: [1, { d: 1, c: null }], a: "x", "€": 1, "\r": 2, "1": true, "😂": 3, ö: 4 })).toBe('{"\\r":2,"1":true,"a":"x","b":[1,{"c":null,"d":1}],"ö":4,"€":1,"😂":3}');
  });
  it("writes numbers and texts as JavaScript does", () => {
    expect(sortedJson([1.0, -0, 1e21, 1e-7, 333333333.33333329, "a\u0001\"\\/\n", ""])).toBe('[1,0,1e+21,1e-7,333333333.3333333,"a\\u0001\\"\\\\/\\n",""]');
    expect(sortedJson([[], {}, [[]]])).toBe("[[],{},[[]]]");
  });
  it("is JSON.stringify's where nothing has to be sorted", () => {
    const value: JsonValue = { a: [{ b: "x", c: [1, 2, { d: null }] }, false], e: {} };
    expect(sortedJson(value)).toBe(JSON.stringify(value));
  });
  it("doesn't throw: half a character pair, an own `__proto__`, and any depth", () => {
    expect(sortedJson("\ud800")).toBe('"\\ud800"');
    expect(sortedJson(JSON.parse('{"__proto__":{"x":1},"a":{"__proto__":2,"b":1}}'))).toBe('{"a":{"b":1}}');
    let deep: JsonValue = 1;
    for (let i = 0; i < 100_000; i++) deep = i % 2 === 0 ? [deep] : { a: deep };
    expect(sortedJson(deep)).toHaveLength(1 + 50_000 * 2 + 50_000 * 6);
  });
});

describe("approvalAskId", () => {
  const action = { pause: "resp_1", toolName: "pay", arguments: { to: "Ann", sum: 1 } };
  const id = approvalAskId("call_1", action);

  it("is the call's id and 32 hex characters, the same each time and in any order of the members", () => {
    expect(id).toMatch(/^approval_call_1@[0-9a-f]{32}$/);
    expect(approvalAskId("call_1", { pause: "resp_1", toolName: "pay", arguments: { sum: 1.0, to: "Ann" } })).toBe(id);
    // The form itself: a change here gives each waiting question another id.
    expect(id).toBe(`approval_call_1@${byNode(bytes('["resp_1","pay",{"sum":1,"to":"Ann"}]')).slice(0, 32)}`);
  });
  it("is another one for another call, pause, tool or argument", () => {
    const others = [
      approvalAskId("call_2", action), approvalAskId("call_1", { ...action, pause: "resp_2" }), approvalAskId("call_1", { ...action, pause: "" }), approvalAskId("call_1", { ...action, toolName: "pay2" }),
      approvalAskId("call_1", { ...action, arguments: { to: "Ann", sum: 2 } }), approvalAskId("call_1", { ...action, arguments: { to: "Ann", sum: "1" } }), approvalAskId("call_1", { ...action, arguments: '{"to":"Ann","sum":1}' }),
      approvalAskId("call_1", { pause: 'resp_1","pay', toolName: "", arguments: action.arguments }),
    ];
    expect(new Set([id, ...others]).size).toBe(others.length + 1);
  });
  it.each(["lists", "objects"])("reads arguments 900 levels deep, so that a cut below changes nothing: %s", (what) => {
    const nested = (levels: number, end: JsonValue): JsonValue => {
      let v = end;
      for (let i = 0; i < levels; i++) v = what === "lists" ? [v] : { a: v };
      return v;
    };
    const idOf = (input: JsonValue): string => approvalAskId("c", { ...action, arguments: input });
    for (const levels of [1, 899, 900]) expect(idOf(nested(levels, 1)), `${levels}`).not.toBe(idOf(nested(levels, 2)));
    for (const levels of [901, 1_000, 50_000]) {
      expect(idOf(nested(levels, 1)), `${levels}`).toBe(idOf(nested(levels, 2)));
      // As an event has it that was cut there, and as an app has it whole.
      expect(idOf(nested(levels, 1))).toBe(idOf(nested(900, "[MaxDepth]")));
    }
  });
  it("takes any id of a call, also one with the sign in it", () => {
    expect(approvalAskId("a@b", action)).toBe(id.replace("call_1", "a@b"));
    expect(approvalAskId("", action)).toBe(id.replace("call_1", ""));
  });
});
