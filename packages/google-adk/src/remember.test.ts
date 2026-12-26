/**
 * What a rebuild after a fault keeps of the events (withoutMediaContent): not the
 * content of sound and images, and still enough that every later event maps as
 * if no fault had happened.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgEvent, type JsonValue, StreamAssembler } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";
import { MEDIA_STAND_IN, withoutMediaContent } from "./remember.js";

type Obj = { [k: string]: JsonValue };
const SOUND = "U09VTkQ=".repeat(100);
const event = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "inv", author: "spike", id: "e", timestamp: 1, actions: {}, content: { role: "model", parts }, ...extra });
const media = (data: string, mimeType = "audio/pcm;rate=24000"): Obj => ({ inlineData: { mimeType, data, displayName: "clip" }, thought: false });

afterEach(() => vi.restoreAllMocks());

/** Pushes the events, with one more that fails inside the facet before the event at `fault`. */
function pushed(events: Obj[], fault?: number): AgEvent[] {
  const drain = StreamAssembler.prototype.drain;
  let armed = false;
  vi.spyOn(StreamAssembler.prototype, "drain").mockImplementation(function (this: StreamAssembler) {
    const out = drain.call(this);
    if (!armed) return out;
    armed = false;
    throw new Error("planted");
  });
  const n = createAdkNormalizer({ invokeId: "s" });
  const out: AgEvent[] = [];
  events.forEach((e, i) => {
    if (i === fault) {
      armed = true;
      const failed = n.push(event([{ text: "lost" }]));
      expect(failed.map((x) => x.type)).toEqual(["error"]);
    }
    out.push(...n.push(e));
  });
  out.push(...n.flush());
  vi.restoreAllMocks();
  return out;
}
const withoutSeq = (events: AgEvent[]): unknown[] => events.map(({ seq: _seq, ...rest }) => rest);

describe("withoutMediaContent", () => {
  it("shortens the content of each media part, and nothing else", () => {
    const e = event([{ text: "a" }, media(SOUND), media(SOUND, "image/png")], { usageMetadata: { promptTokenCount: 1 } });
    const before = structuredClone(e);
    expect(withoutMediaContent(e)).toEqual(event([{ text: "a" }, media(MEDIA_STAND_IN), media(MEDIA_STAND_IN, "image/png")], { usageMetadata: { promptTokenCount: 1 } }));
    expect(e).toEqual(before);
  });

  it("returns every other event itself", () => {
    for (const e of [event([{ text: SOUND }]), event([media("")]), event([media(SOUND)], { interactionId: "i1" }), { content: null }, { content: { parts: [null, { inlineData: null }, { inlineData: { data: 5 } }] } }, "text", null, undefined])
      expect(withoutMediaContent(e)).toBe(e);
  });
});

describe("a fault during a long session", () => {
  const live = [event([media(SOUND)]), event([], { outputTranscription: { text: "Hel" }, partial: true }), event([media(SOUND)]), event([], { outputTranscription: { text: "lo" }, partial: true }), event([media(SOUND)]), event([], { outputTranscription: { text: "Hello", finished: true }, partial: false }), event([], { turnComplete: true, modelVersion: "m" }), event([media(SOUND)])];

  it("changes no later event of a live session, and the client gets all of the sound", () => {
    const reference = withoutSeq(pushed(live));
    expect(JSON.stringify(reference).split(SOUND).length - 1).toBe(4);
    for (let i = 1; i < live.length; i++) expect(withoutSeq(pushed(live, i)), `a fault before event ${i}`).toEqual(reference);
  });

  it("the rebuild is given no sound", () => {
    const block = vi.spyOn(StreamAssembler.prototype, "contentBlock");
    const drain = StreamAssembler.prototype.drain;
    let armed = false;
    vi.spyOn(StreamAssembler.prototype, "drain").mockImplementation(function (this: StreamAssembler) {
      const out = drain.call(this);
      if (!armed) return out;
      armed = false;
      throw new Error("planted");
    });
    const n = createAdkNormalizer({ invokeId: "s" });
    n.push(event([media(SOUND)]));
    expect(JSON.stringify(block.mock.calls)).toContain(SOUND);
    block.mockClear();
    armed = true;
    n.push(event([], { turnComplete: true, modelVersion: "m" }));
    expect(JSON.stringify(block.mock.calls)).toContain(MEDIA_STAND_IN);
    expect(JSON.stringify(block.mock.calls)).not.toContain(SOUND);
  });

  it("an Interactions response's repeated close with an image still maps to nothing", () => {
    const close = (id: string, data: string): Obj => event([{ text: "Here it is." }, media(data, "image/png")], { id, partial: false, turnComplete: true, interactionId: "i1" });
    const once = withoutSeq(pushed([close("a", SOUND)]));
    expect(withoutSeq(pushed([close("a", SOUND), close("b", SOUND)]))).toEqual(once);
    expect(withoutSeq(pushed([close("a", SOUND), close("b", SOUND)], 1))).toEqual(once);
    // Another image is another close, also after a fault.
    const other = [close("a", SOUND), close("b", `${SOUND}QUJD`)];
    expect(withoutSeq(pushed(other)).length).toBeGreaterThan(once.length);
    expect(withoutSeq(pushed(other, 1))).toEqual(withoutSeq(pushed(other)));
  });
});
