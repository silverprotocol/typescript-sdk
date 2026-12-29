/**
 * Where in the run a chunk comes from: ADK puts the step of a Workflow (`nodeInfo`) and the branch of a
 * ParallelAgent (`branch`) on every chunk of a streamed response. A partial event carries it only when
 * the last event of the same author in the turn had another; any other event always does.
 */
import { AgBlock, AgEvent, type JsonValue, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const chunk = (text: string, extra: Obj, author = "a"): Obj => ({ invocationId: "i", author, partial: true, content: { role: "model", parts: [{ text }] }, ...extra });
const node = (path: string, extra: Obj = {}): Obj => ({ nodeInfo: { path }, ...extra });

/** What each native gives: the blocks its text went to, and the raw members beside it. */
function drive(natives: Obj[]): Array<{ text: string[]; raw: unknown[] }> {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
  return natives.map((native) => {
    const events = n.push(toJsonValue(native));
    for (const e of events) AgEvent.parse(e);
    return {
      text: events.flatMap((e) => (e.type === "text.delta" ? [e.id ?? ""] : [])),
      raw: events.flatMap((e): unknown[] => {
        if (e.type !== "content.block") return [];
        const block = AgBlock.parse(e.block);
        return block.type === "provider-raw" ? [block.raw] : [];
      }),
    };
  });
}
const raws = (natives: Obj[]): unknown[][] => drive(natives).map((d) => d.raw);

describe("where in the run a chunk comes from", () => {
  it("is carried once for the chunks of one step, and on the event that ends them", () => {
    const natives = [...Array.from({ length: 20 }, () => chunk("word ", node("w.a"))), { ...chunk("word ".repeat(20), node("w.a")), partial: false }];
    const got = raws(natives);
    expect(got[0]).toEqual([{ nodeInfo: { path: "w.a" } }]);
    expect(got.slice(1, 20).flat()).toEqual([]);
    expect(got[20]).toEqual([{ nodeInfo: { path: "w.a" } }]);
  });

  it("is carried once for each of two agents whose chunks alternate, and each has a text block of its own", () => {
    const of = (author: string) => chunk(`${author} `, { branch: `p.${author}` }, author);
    const got = drive([of("a"), of("b"), of("a"), of("b"), of("a")]);
    expect(got.map((d) => d.raw)).toEqual([[{ branch: "p.a" }], [{ branch: "p.b" }], [], [], []]);
    const [a, b, a2, b2, a3] = got.map((d) => d.text.join());
    expect(a).not.toBe(b);
    expect([a2, b2, a3]).toEqual([a, b, a]);
  });

  it("is carried again when any part of it changes, or is gone in between", () => {
    const places: Obj[] = [node("w.a"), node("w.b"), node("w.b", { branch: "p" }), node("w.b", { branch: "p", isolationScope: "s" }), node("w.b", { branch: "p", isolationScope: "s", candidateIndex: 1 })];
    expect(raws(places.map((place) => chunk("x", place)))).toEqual(places.map((place) => [place]));
    expect(raws([chunk("x", node("w.a")), chunk("y", {}), chunk("z", node("w.a"))])).toEqual([[node("w.a")], [], [node("w.a")]]);
  });

  it("is no reason to leave out anything beside it", () => {
    expect(raws([chunk("x", node("w.a")), chunk("y", node("w.a", { avgLogprobs: -1 })), chunk("z", node("w.a", { output: 7 }))])).toEqual([[node("w.a")], [{ avgLogprobs: -1 }], [{ output: 7 }]]);
  });

  it("is carried anew in the next turn", () => {
    // Another author's events end the turn, so only the new turn tells that the place is new.
    const end: Obj = { invocationId: "i", author: "b", turnComplete: true };
    const live = (extra: Obj): Obj => chunk("x", { branch: "p", ...extra });
    const n = createAdkNormalizer({ invokeId: "i" });
    const events = [live({}), { invocationId: "i", author: "b", interrupted: true }, end, live({})].flatMap((e) => n.push(toJsonValue(e)));
    expect(events.filter((e) => e.type === "turn.start")).toHaveLength(2);
    expect(events.filter((e) => e.type === "content.block" && JSON.stringify(e.block).includes('"branch":"p"'))).toHaveLength(2);
  });
});
