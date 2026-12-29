/**
 * An error message ADK reports without an error code, as RemoteA2AAgent does
 * for a remote agent's failed call. The facet emits one fixed statement in
 * place of the message, in the event-level provider-raw block, whoever wrote
 * the event, and does not carry the relay's `a2a:error` entry. The natives are
 * the shapes @google/adk 2.5.0, 2.6.0 and 2.7.0 yield; every free text in them
 * is a planted value.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue, REQUEST_FAILED } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const PLANTED = "PLANTED-7f3a";
/** How this line closes a turn on a message beside a code that is not a string. */
const OTHER_CODE_CLOSE = "done";
const STATEMENT = "ADK reported an error message without an error code. The message is left out.";

function drive(natives: Obj[], host: boolean): AgEvent[] {
  const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk", hostCompletion: host });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
}
/** No emitted event and no part of the fold holds a planted value. */
function expectNonePlanted(out: AgEvent[], label: string): void {
  expect(JSON.stringify(out), label).not.toContain("PLANTED");
  const r = new Reducer();
  for (const e of out) r.push(e);
  expect(r.needsResync, label).toBe(false);
  expect(JSON.stringify(r.result()), label).not.toContain("PLANTED");
}
const raws = (out: AgEvent[]): unknown[] =>
  out.flatMap((e) => {
    const block: unknown = e.type === "content.block" ? Reflect.get(e, "block") : undefined;
    return typeof block === "object" && block !== null && Reflect.get(block, "type") === "provider-raw" ? [Reflect.get(block, "raw")] : [];
  });
const failure = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "remote", turnComplete: true, ...extra });
const failedTask: Obj = { kind: "status-update", status: { state: "failed", message: { kind: "message", role: "agent", parts: [{ kind: "text", text: PLANTED }] } } };
const requestError = `A2A request failed: HTTP error: 401 Unauthorized. Response: ${PLANTED}`;

/** Each failure as [label, the native]. */
const failures: Array<[string, Obj]> = [
  ["an agent card address ADK repeats", failure({ errorMessage: `Failed to initialize remote A2A agent remote: Request cannot be constructed from a URL that includes credentials: http://user:${PLANTED}@example.test/card` })],
  ["an agent card that is not there", failure({ errorMessage: `Failed to initialize remote A2A agent remote: Failed to fetch Agent Card from http://example.test/${PLANTED}/agent/.well-known/agent-card.json: 404` })],
  ["an agent card and a service address ADK repeats", failure({ errorMessage: `Failed to initialize remote A2A agent remote: Agent card RPC URL must have the same origin as the location the card was fetched from (http://example.test/card?k=${PLANTED}): http://other.test/rpc?k=${PLANTED}` })],
  ["an agent card that is not JSON", failure({ errorMessage: `Failed to initialize remote A2A agent remote: Unexpected token '<', "<html>${PLANTED}" is not valid JSON` })],
  ["a failed request", failure({ errorMessage: requestError, customMetadata: { "a2a:error": requestError, "a2a:request": { message: PLANTED } } })],
  ["a failed request before @google/adk 2.6.0, which records no entry", failure({ errorMessage: `HTTP error: 500. Response: ${PLANTED}` })],
  ["a failed task", failure({ errorMessage: PLANTED, customMetadata: { "a2a:response": failedTask, "a2a:task_id": "task-1" } })],
];

describe("createAdkNormalizer — an error message without an error code", () => {
  it("carries the fixed statement in one provider-raw block, and nothing of the message, for each failure, with and without the host-completion event", () => {
    for (const [label, native] of failures) {
      for (const host of [false, true]) {
        const out = drive([native], host);
        expect(raws(out), label).toEqual([{ errorMessage: STATEMENT }]);
        expect(out.some((e) => e.type === "error"), label).toBe(false);
        expect(out.filter((e) => /^turn\.(done|error|abort)$/.test(e.type)).map((e) => e.type), label).toEqual(["turn.done"]);
        expectNonePlanted(out, label);
      }
    }
  });

  it("does so after streamed text, and keeps the text", () => {
    for (const [label, native] of failures) {
      const text: Obj = { invocationId: "inv-1", author: "remote", partial: true, content: { role: "model", parts: [{ text: "So far." }] } };
      const out = drive([text, native], true);
      expect(raws(out), label).toEqual([{ errorMessage: STATEMENT }]);
      expect(out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])), label).toEqual(["So far."]);
      expectNonePlanted(out, label);
    }
  });

  it("keeps a host's other metadata entries beside the statement, and drops a member left empty", () => {
    const [, native] = failures[4]!;
    const out = drive([{ ...native, customMetadata: { "a2a:error": PLANTED, note: "kept" } }], true);
    expect(raws(out)).toEqual([{ customMetadata: { note: "kept" }, errorMessage: STATEMENT }]);
    expectNonePlanted(out, "note");
  });

  it("omits the a2a:error entry from any event that has it: one without a message, one with an error code, one with content", () => {
    const entry: Obj = { customMetadata: { "a2a:error": PLANTED } };
    expect(raws(drive([failure(entry)], true))).toEqual([]);
    expect(raws(drive([failure({ customMetadata: { "a2a:error": { nested: PLANTED } } })], true))).toEqual([]);
    for (const extra of [{}, { errorCode: "E", errorMessage: "coded" }, { content: { role: "model", parts: [{ text: "Hi" }] } }] as Obj[]) expectNonePlanted(drive([failure({ ...entry, ...extra })], true), JSON.stringify(extra));
  });

  it("does not vary with the message, nor with who wrote the event: any two give byte-identical output", () => {
    const one = JSON.stringify(drive([failure({ errorMessage: "a" })], true));
    for (const message of ["", STATEMENT, PLANTED, PLANTED.repeat(50), { nested: PLANTED }, [PLANTED], 5, false] as JsonValue[]) expect(JSON.stringify(drive([failure({ errorMessage: message })], true)), JSON.stringify(message).slice(0, 40)).toBe(one);
    for (const [label, native] of failures) expect(JSON.stringify(drive([native], true)), label).toBe(one);
  });

  it("only a string with a visible character is a code: beside anything else the statement stands in for the message, on every path, and the turn closes as it did", () => {
    const blank: JsonValue[] = ["", " ", "\t\n", "\u00a0", "\u200b", "\u2060\ufeff", "\u3164"];
    const others: JsonValue[] = [null, 0, 429, true, false, {}, { nested: 1 }, []];
    const none: Obj[] = [{}];
    for (const [codes, closes] of [[none, []], [blank.map((c): Obj => ({ code: c })), ["error"]], [others.map((c): Obj => ({ code: c })), [OTHER_CODE_CLOSE]]] as Array<[Obj[], string[]]>) {
      for (const holder of codes) {
        const label = JSON.stringify(holder);
        const camel: Obj = "code" in holder ? { errorCode: holder["code"] ?? null } : {};
        const snake: Obj = "code" in holder ? { error_code: holder["code"] ?? null } : {};
        const relay: Obj = { "a2a:error": PLANTED };
        const natives: Array<[string, Obj]> = [
          ["mapped", { ...failure({ errorMessage: PLANTED, customMetadata: relay }), ...camel }],
          ["mapped, relayed snake code", { ...failure({ errorMessage: PLANTED, custom_metadata: relay }), ...camel, ...snake }],
          ["unparsed", { author: "remote", errorMessage: PLANTED, customMetadata: relay, ...camel }],
          ["unparsed snake", { author: "remote", error_message: PLANTED, custom_metadata: relay, ...snake }],
          ["unparsed, both spellings", { author: "remote", errorMessage: PLANTED, error_message: PLANTED, ...camel, ...snake }],
        ];
        for (const [path, native] of natives) {
          for (const host of [false, true]) {
            const tag = `${label} ${path} host=${host}`;
            const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk", hostCompletion: host });
            const out = [...n.push(toJsonValue(native)), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
            expect(JSON.stringify(out), tag).not.toContain("PLANTED");
            expect(JSON.stringify(out), tag).toContain(STATEMENT);
            const r = new Reducer();
            for (const e of out) r.push(e);
            expect(JSON.stringify(r.result()), tag).not.toContain("PLANTED");
            if (!path.startsWith("mapped")) continue;
            const terminals = out.filter((e) => /^turn\.(done|error|abort)$/.test(e.type));
            expect(terminals.map((e) => e.type), tag).toEqual([`turn.${closes[0] ?? "done"}`]);
            if (closes[0] !== "error" || codes !== none && typeof holder["code"] !== "string") continue;
            for (const e of out) expect(() => AgEvent.parse(e), tag).not.toThrow();
            expect(terminals[0], tag).toMatchObject({ message: STATEMENT });
            expect(terminals[0], tag).not.toHaveProperty("code");
          }
        }
      }
    }
  });

  it("a code in one spelling beside a blank one in the other is the code of an unparsed native: its message has the text of a coded one (negative control)", () => {
    for (const codes of [{ errorCode: " ", error_code: "E" }, { errorCode: "E", error_code: "" }] as Obj[]) {
      const out = drive([{ author: "remote", ...codes, errorMessage: "coded", error_message: "coded" }], true);
      expect(out.flatMap((e) => (e.type === "ext.google.unparsed" ? [Reflect.get(e, "native")] : []))).toEqual([{ author: "remote", ...codes, errorMessage: REQUEST_FAILED, error_message: REQUEST_FAILED }]);
    }
  });

  it("a second failure, or one after a final reply or a coded error, leaves the fold in sync, with and without the host-completion event", () => {
    const [, failed] = failures[0]!;
    const [, request] = failures[4]!;
    const reply = failure({ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" });
    const coded = failure({ errorCode: "429", errorMessage: "Quota exceeded." });
    const chunk = failure({ turnComplete: false, partial: true, content: { role: "model", parts: [{ text: "Do" }] } });
    const sse: Obj[] = [chunk, { ...reply, partial: false }];
    for (const [label, natives] of [["two", [failed, request]], ["three", [failed, request, failed]], ["after a reply", [reply, failed]], ["after a streamed reply", [...sse, failed]], ["after a coded error", [coded, failed]], ["between replies", [reply, failed, reply]], ["before a reply", [failed, reply]]] as Array<[string, Obj[]]>) {
      for (const host of [false, true]) expectNonePlanted(drive(natives, host), `${label} host=${host}`);
    }
  });

  it("does not carry the message of an event that also has content, or of a partial one", () => {
    for (const code of [{}, { errorCode: "" }, { errorCode: null }] as Obj[]) {
      for (const extra of [{ content: { role: "model", parts: [{ text: "Hi" }] } }, { content: { role: "model", parts: [{ functionCall: { id: "c", name: "f", args: {} } }] } }, { partial: true, turnComplete: false }, { partial: true, turnComplete: false, content: { role: "model", parts: [{ text: "Hi" }] } }] as Obj[]) {
        for (const host of [false, true]) {
          const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk", hostCompletion: host });
          const out = JSON.stringify([...n.push(toJsonValue(failure({ errorMessage: PLANTED, ...code, ...extra }))), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()]);
          expect(out, JSON.stringify([code, extra, host])).not.toContain("PLANTED");
          expect(out, JSON.stringify([code, extra, host])).toContain(STATEMENT);
        }
      }
    }
  });

  it("replaces a message of any type in a native carried as ext.google.unparsed, and one that has a code by the general text", () => {
    const unparsed = (native: Obj): unknown => drive([native], true).flatMap((e) => (e.type === "ext.google.unparsed" ? [Reflect.get(e, "native")] : []))[0];
    for (const key of ["errorMessage", "error_message"]) {
      for (const message of [PLANTED, "", { nested: PLANTED }, [PLANTED], 0, 7, false, true] as JsonValue[]) expect(unparsed({ author: "remote", [key]: message }), `${key} ${JSON.stringify(message)}`).toEqual({ author: "remote", [key]: STATEMENT });
      expect(unparsed({ author: "remote", [key]: null }), key).toEqual({ author: "remote", [key]: null });
    }
    expect(unparsed({ author: "remote", errorCode: "E", errorMessage: "coded" })).toEqual({ author: "remote", errorCode: "E", errorMessage: REQUEST_FAILED });
    expect(unparsed({ author: "remote", error_code: "E", error_message: "coded" })).toEqual({ author: "remote", error_code: "E", error_message: REQUEST_FAILED });
  });

  it("reads and omits under both spellings in a native carried as ext.google.unparsed", () => {
    const camel = failures.map(([label, { invocationId: _i, ...native }]): [string, Obj] => [label, native]);
    for (const [label, native] of camel) {
      const snake: Obj = Object.fromEntries(Object.entries(native).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), v]));
      for (const [spelling, given] of [["errorMessage", native], ["error_message", snake]] as Array<[string, Obj]>) {
        const before = JSON.stringify(given);
        const out = drive([given], true);
        const unparsed = out.flatMap((e) => (e.type === "ext.google.unparsed" ? [Reflect.get(e, "native")] : []));
        expect(unparsed, `${label} ${spelling}`).toHaveLength(1);
        expect(unparsed[0], `${label} ${spelling}`).toMatchObject({ [spelling]: STATEMENT });
        expect(JSON.stringify(given)).toBe(before);
        expectNonePlanted(out, `${label} ${spelling}`);
      }
    }
  });

  it("a model error, which has a code, has the general text and its code (negative control)", () => {
    const out = drive([failure({ errorCode: "429", errorMessage: "Quota exceeded." })], true);
    expect(out.find((e) => e.type === "turn.error")).toMatchObject({ code: "429", message: REQUEST_FAILED });
    expect(JSON.stringify(out)).not.toContain(STATEMENT);
  });

  it("a code beside a message that is not a string is no pair: the code and the general text ride the provider-raw block", () => {
    expect(raws(drive([failure({ errorCode: "INVOCATION_ABORTED" })], true))).toEqual([]);
    expect(raws(drive([failure({ errorCode: "SAFETY", errorMessage: { detail: 1 } })], true))).toEqual([{ errorCode: "SAFETY", errorMessage: REQUEST_FAILED }]);
  });

  it("an event with neither a message nor the entry carries no statement (negative control)", () => {
    expect(raws(drive([failure({ errorMessage: null, content: { role: "model", parts: [{ text: "Hi" }] } })], true))).toEqual([]);
  });
});
