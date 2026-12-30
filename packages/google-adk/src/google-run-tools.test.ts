/** A tool that Google runs: its call and its result are each a block of their own, as Google sent them, and no tool card. */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const call = (id: Obj): Obj => ({ toolCall: { ...id, toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["height"] } } });
const response = (id: Obj): Obj => ({ toolResponse: { ...id, toolType: "GOOGLE_SEARCH_WEB", response: { found: "330 m" } } });
const ID: Obj = { id: "s1" };
const CASES: [string, Obj[]][] = [
  ["a call with an id", [call(ID)]],
  ["a call without an id", [call({})]],
  ["a result with an id", [response(ID)]],
  ["a result without an id", [response({})]],
  ["a call and its result with the same id", [call(ID), response(ID)]],
];
const text = (t: string): Obj => ({ text: t });
const ev = (parts: Obj[], more: Obj): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const END: Obj = { partial: false, finishReason: "STOP" };
/** How ADK gives a reply: in one event, or in pieces, with an event that closes it and repeats all of them. */
const WAYS: [string, (parts: Obj[]) => Obj[]][] = [
  ["whole", (parts) => [ev([...parts, text("330 m.")], END)]],
  ["streamed, all parts in one piece", (parts) => [ev([...parts, text("330")], { partial: true }), ev([text(" m.")], { partial: true }), ev([...parts, text("330 m.")], END)]],
  ["streamed, each part in a piece of its own", (parts) => [...parts.map((part) => ev([part, text("3")], { partial: true })), ev([...parts, text("3".repeat(parts.length))], END)]],
];

describe.each(WAYS)("a tool that Google runs, %s", (_way, give) => {
  it.each(CASES)("%s: one provider-raw block for each part, and no tool event", (_what, parts) => {
    const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
    const out = [...give(parts).flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    expect(out.flatMap((e) => (e.type === "content.block" ? [Object(e.block) as Obj] : [])).map((block) => [block["type"], block["raw"]])).toEqual(parts.map((part) => ["provider-raw", part]));
    expect(out.filter((e) => e.type.startsWith("tool."))).toEqual([]);
    expect(reduce(out).needsResync).toBe(false);
  });
});
