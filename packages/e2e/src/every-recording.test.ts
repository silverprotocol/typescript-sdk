/**
 * every-recording.test.ts: what has to hold for whatever a framework gave, tried on every recorded run of every package.
 */
import { type AgMessage, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { PACKAGES } from "./package-runs.js";

const thrower = (): never => {
  throw new Error("planted");
};
class Item {
  constructor(members: object) {
    Object.assign(this, members);
  }
}
/** What an app's process can hold in place of plain JSON. Each keeps the native's own members. */
const LIVE: readonly [string, (native: object) => unknown][] = [
  ["a member that throws when it's read", (o) => Object.defineProperty({ ...o }, "later", { get: thrower, enumerable: true })],
  ["a member that throws at its second reading", (o) => { let reads = 0; return Object.defineProperty({ ...o }, "later", { get: () => (reads++ === 0 ? 1 : thrower()), enumerable: true }); }],
  ["a class instance", (o) => new Item(o)],
  ["no prototype", (o) => Object.assign(Object.create(null) as object, o)],
  ["itself inside", (o) => { const c: Record<string, unknown> = { ...o }; c["later"] = c; return c; }],
  ["members that JSON doesn't have", (o) => ({ ...o, later: undefined, a: 1n, b: new Date(0), c: Number.NaN, d: () => 1, e: new Error("words") })],
];

/** The texts of a turn's messages, one after the other. */
const textsOf = (message: AgMessage): string[] => message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));

/** What is wrong with the messages of one run: one that holds nothing, or a text that stands twice in a row. */
function faults(messages: readonly AgMessage[]): string[] {
  const found: string[] = [];
  messages.forEach((message, i) => {
    if (message.content.length === 0) found.push(`an empty message of the ${message.role}`);
    textsOf(message).forEach((text, k, all) => { if (text.length > 20 && text === all[k - 1]) found.push(`twice in one message: ${text.slice(0, 60)}`); });
    const before = messages[i - 1];
    if (before?.role !== message.role || before.turnId !== message.turnId) return;
    const [was, is] = [textsOf(before).join(""), textsOf(message).join("")];
    if (is.length > 20 && was === is) found.push(`the same message twice: ${is.slice(0, 60)}`);
  });
  return found;
}
it("the check itself finds an empty message and a text that stands twice", () => {
  const text = (words: string): AgMessage["content"][number] => ({ type: "text", text: words });
  const says = (id: string, ...words: string[]): AgMessage => ({ id, role: "assistant", turnId: "t", content: words.map(text) });
  const words = "It is sunny in Turin, with 21 degrees.";
  expect(faults([says("a"), says("b", "ok", "ok"), says("c", words, words), says("d", words), says("e", words)]).map((one) => one.slice(0, 22))).toEqual(["an empty message of th", "twice in one message: ", "the same message twice"]);
  expect(faults([says("a", words), { ...says("b", words), turnId: "u" }, { ...says("c", words), turnId: "u", role: "user" }])).toEqual([]);
});

describe.each(Object.entries(PACKAGES))("%s, every recorded run", (_name, { create, streams }) => {
  const folded = () => streams.map((natives) => { const n = create({}); return reduce([...natives.flatMap((one) => n.push(one)), ...n.flush()]); });

  it("leaves no message empty, and says no text twice in a row", () => {
    const found = folded().flatMap(({ result: { messages } }, run) => faults(messages).map((one) => `run ${run}: ${one}`));
    expect(found).toEqual([]);
  });

  it.each(LIVE)("never throws at %s", (_what, plant) => {
    for (const natives of streams) {
      const n = create({});
      expect(() => {
        for (const one of natives) n.push(typeof one === "object" && one !== null && !Array.isArray(one) ? plant(one) : one);
        n.flush();
      }).not.toThrow();
    }
  });
});
