/**
 * Without host completion a turn closes at the first finished event, which can
 * be an image that arrived while text was streaming. ADK 2.7.0 then repeats the
 * text: the closed turn has it already, and nothing may follow its end.
 */
import { describe, expect, it } from "vitest";
import { JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (part: Obj, extra: Obj): Obj => ({ invocationId: "inv-1", author: "a", modelVersion: "gemini-3.8-flash", content: { role: "model", parts: [part] }, ...extra });

describe("createAdkNormalizer — ADK's repeat of a closed turn's text", () => {
  it("adds nothing after the turn's end", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const events = [
      ev({ text: "A cat." }, { partial: true }),
      ev({ inlineData: { mimeType: "image/png", data: "AAAA" } }, { partial: false, finishReason: "STOP" }),
      ev({ text: "A cat." }, { partial: false, finishReason: "STOP" }),
    ].flatMap((e) => n.push(toJsonValue(e)));
    events.push(...n.flush());
    expect(events.at(-1)?.type).toBe("turn.done");
    const r = new Reducer();
    for (const e of events) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(JSON.stringify(r.result().messages)).toContain("gemini-3.8-flash");
  });
});
