/** Text answers of a Live session, as ADK's Live aggregator yields them (utils/live_connection_utils.js, @google/adk 2.7.0):
 *  chunks, then all of the call's text once more. An event about the connection can stand anywhere between, and ADK keeps the
 *  text it has. Only a new connection begins with none. */
import { type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (more: Obj): Obj => ({ invocationId: "i", author: "a", longRunningToolIds: [], actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} }, ...more });
const chunk = (text: string): Obj => ev({ partial: true, content: { role: "model", parts: [{ text }] } });
const all = (text: string): Obj => ev({ partial: false, content: { role: "model", parts: [{ text }] } });
const done = ev({ turnComplete: true });
const EVENTS: [string, Obj][] = [
  ["a handle", ev({ liveSessionResumptionUpdate: { newHandle: "h", resumable: true } })],
  ["a handle with the model's name", ev({ liveSessionResumptionUpdate: { newHandle: "h", resumable: true }, modelVersion: "m" })],
  ["the end of the connection told ahead", ev({ goAway: { timeLeft: "5s" } })],
];
const read = (natives: Obj[]): string[] => {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const reader = new Reducer();
  for (const e of [...[...natives, { type: "__host_complete__" }].flatMap((native) => n.push(structuredClone(native))), ...n.flush()]) reader.push(e);
  expect(reader.needsResync).toBe(false);
  return reader.result().messages.map(({ content }) => content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""));
};

describe.each(EVENTS)("%s", (_name, event) => {
  it("in the middle of an answer or at its end: the text stands there once", () => {
    for (const natives of [[chunk("Hello "), event, chunk("world."), all("Hello world."), done], [chunk("Hello "), chunk("world."), event, all("Hello world."), done], [chunk("Hello "), event, event, chunk("world."), event, all("Hello world."), done]])
      expect(read(natives)).toEqual(["Hello world."]);
  });
  it("then a new connection, which repeats only what came since", () => {
    expect(read([chunk("Hel"), chunk("lo. "), event, chunk("Hi "), chunk("there."), all("Hi there."), done])).toEqual(["Hello. Hi there."]);
  });
  it("then another text, which is no repeat: it goes out", () => {
    expect(read([chunk("Hello."), event, all("Goodbye."), done])).toEqual(["Hello.Goodbye."]);
  });
});
