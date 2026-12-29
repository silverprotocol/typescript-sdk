/**
 * An error that can pass by itself says so (spec §5, `retriable`), and the answer of an agent's step in a Workflow goes out once.
 */
import * as adk from "@google/adk";
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const drive = (natives: Obj[]): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
};

afterEach(() => vi.unstubAllGlobals());

describe("retriable", () => {
  const retriable = (errorCode: string, errorMessage: string): unknown[] =>
    drive([{ invocationId: "i", author: "a", errorCode, errorMessage }]).flatMap((e) => (e.type === "error" || e.type === "turn.error" ? [e.retriable] : []));
  // As ADK 2.7.0 words it for every 429 (models/google_llm.js).
  const LIMIT = "\nOn how to mitigate this issue, please refer to:\n\nhttps://google.github.io/adk-docs/agents/models/google-gemini/#error-code-429-resource_exhausted\n\n\n{\"error\":{}}";

  it("is true on both events for a limit, an overload and a fault of the server", () => {
    for (const code of ["408", "429", "500", "502", "503", "504"]) expect(retriable(code, "words"), code).toEqual([true, true]);
    expect(retriable("UNKNOWN_ERROR", LIMIT)).toEqual([true, true]);
  });

  // The package knows ADK's own 429 by the advice in front of its text. If ADK words it anew, this fails.
  it("is true for the 429 that the installed ADK makes itself, and for a 503; not for a 403", async () => {
    adk.setLogLevel(adk.LogLevel.ERROR);
    for (const [status, expected] of [[429, true], [503, true], [403, undefined]] as const) {
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { code: status, message: "words" } }), { status, headers: { "content-type": "application/json" } })); // nothing leaves this machine
      const runner = new adk.InMemoryRunner({ appName: "app", agent: new adk.LlmAgent({ name: "a", model: new adk.Gemini({ model: "gemini-3.8-flash", apiKey: "none" }) }) });
      const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
      const natives: Obj[] = [];
      for await (const event of runner.runAsync({ userId: "u", sessionId, newMessage: { role: "user", parts: [{ text: "Go." }] } })) natives.push(JSON.parse(JSON.stringify(event)) as Obj);
      expect(drive(natives).flatMap((e) => (e.type === "error" || e.type === "turn.error" ? [e.retriable] : [])), String(status)).toEqual([expected, expected]);
    }
  });

  it("is absent for every other error: nothing is known then", () => {
    for (const code of ["400", "401", "403", "404", "UNKNOWN_ERROR", "SAFETY", "5030"]) expect(retriable(code, "words"), code).toEqual([undefined, undefined]);
    expect(retriable("UNKNOWN_ERROR", `See: ${LIMIT}`)).toEqual([undefined, undefined]); // another text that only quotes it
  });
});

describe("an agent's step in a Workflow", () => {
  const step = (text: string, output: JsonValue, more: Obj = {}): Obj => ({ invocationId: "i", author: "spike", content: { role: "model", parts: [{ text }] }, output, nodeInfo: { path: "wf.spike", outputFor: ["wf.spike"], messageAsOutput: true }, ...more });
  const raws = (natives: Obj[]): Obj[] => drive(natives).flatMap((e) => {
    const block = e.type === "content.block" ? (e.block as Obj) : {};
    return block["type"] === "provider-raw" ? [block["raw"] as Obj] : [];
  });

  it("its answer is not carried a second time, streamed or not, and its place stays", () => {
    const chunk = (text: string): Obj => ({ invocationId: "i", author: "spike", partial: true, content: { role: "model", parts: [{ text }] }, nodeInfo: { path: "wf.spike" } });
    for (const before of [[], [chunk("An "), chunk("answer.")]]) {
      const out = raws([...before, step("An answer.", "An answer.", before.length > 0 ? { partial: false } : {})]);
      expect(out.some((raw) => "output" in raw)).toBe(false);
      expect(out.at(-1)).toMatchObject({ nodeInfo: { messageAsOutput: true } });
    }
  });

  it("control: a value that differs in one character, one that is no text, and one that ADK does not mark so are carried", () => {
    expect(raws([step("An answer.", "An answer. ")])).toMatchObject([{ output: "An answer. " }]);
    expect(raws([step("{}", {})])).toMatchObject([{ output: {} }]);
    expect(raws([step("An answer.", "An answer.", { nodeInfo: { path: "wf.spike" } })])).toMatchObject([{ output: "An answer." }]);
    // The client got other words than ADK's last event has.
    const streamed: Obj = { invocationId: "i", author: "spike", partial: true, content: { role: "model", parts: [{ text: "An answer. And more." }] }, nodeInfo: { path: "wf.spike" } };
    expect(raws([streamed, step("An answer.", "An answer.", { partial: false })]).some((raw) => raw["output"] === "An answer.")).toBe(true);
  });
});
