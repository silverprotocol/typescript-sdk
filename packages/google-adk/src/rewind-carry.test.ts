/**
 * `actions.rewindBeforeInvocationId` (@google/adk 2.7.0): the invocation a
 * session rewind goes back to. `Runner.rewindAsync` appends the event to the
 * session and does not yield it, so a host that replays `session.events` is
 * the one that feeds it. The facet carries the value and rewinds nothing.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk" });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
}

/** The values a stream carries of one member, in provider-raw blocks, in order. */
const carried = (out: AgEvent[], member: string): unknown[] =>
  out.flatMap((e) => {
    const block: unknown = e.type === "content.block" ? Reflect.get(e, "block") : undefined;
    if (typeof block !== "object" || block === null || Reflect.get(block, "type") !== "provider-raw") return [];
    const raw: unknown = Reflect.get(block, "raw");
    return typeof raw === "object" && raw !== null && Object.hasOwn(raw, member) ? [Reflect.get(raw, member)] : [];
  });

const rewind = (actions: Obj): Obj => ({
  id: "event-1",
  invocationId: "inv-3",
  author: "user",
  actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {}, ...actions },
});

describe("createAdkNormalizer — a session rewind event", () => {
  it("carries rewindBeforeInvocationId verbatim, an empty string included", () => {
    for (const id of ["inv-2", ""]) expect(carried(drive([rewind({ rewindBeforeInvocationId: id })]), "rewindBeforeInvocationId"), JSON.stringify(id)).toEqual([id]);
  });

  it("rides the actions' provider-raw block, beside the other actions it carries", () => {
    const out = drive([rewind({ rewindBeforeInvocationId: "inv-2", endOfAgent: true })]);
    expect(out.flatMap((e) => (e.type === "content.block" ? [Reflect.get(e, "block")] : []))).toEqual([{ type: "provider-raw", vendor: "google", raw: { endOfAgent: true, rewindBeforeInvocationId: "inv-2" } }]);
  });

  it("the event's state change is emitted as any other", () => {
    const out = drive([rewind({ rewindBeforeInvocationId: "inv-2", stateDelta: { topic: "before", added_later: null } })]);
    expect(out.flatMap((e) => (e.type === "state.delta" ? [e.patch] : []))).toEqual([{ topic: "before", added_later: null }]);
  });

  it("an event without it carries none (negative control)", () => {
    expect(carried(drive([rewind({})]), "rewindBeforeInvocationId")).toEqual([]);
  });
});
