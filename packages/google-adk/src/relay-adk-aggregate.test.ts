/**
 * ADK's RemoteA2AAgent yields its own aggregate of a relayed artifact
 * (partial:false and an explicit turnComplete:false, with the artifact's relay
 * record and no branch) at the artifact's appended last chunk, or else just
 * before the task's final status update when that update carries a message
 * with parts and its metadata does not set adk_partial. That aggregate is the
 * text of the artifact's chunks as ADK aggregated them: a chunk that does not
 * append starts it again, a chunk whose artifact metadata sets adk_partial is
 * left out, and a relayed Task ends it. The facet follows that aggregation, so
 * an aggregate whose parts are all text and whose text equals its artifact's
 * aggregation renders nothing; one that does not (a host that drops partial
 * events, an aggregate that holds a thought part, an empty text part or
 * another non-text part) is read as any repeat is. A relayed Task or agent-role
 * Message is read as before: one that restates text an earlier restatement
 * already restated, or that comes after the artifact's last chunk, renders it
 * again (a stated limit). The engine-built streams in
 * e2e/fixtures/adk-a2a-relay, at @google/adk 2.4.0 and 2.5.0.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

const FIXTURES = join(import.meta.dirname, "..", "..", "e2e", "fixtures", "adk-a2a-relay");
const VERSIONS = ["2.4.0", "2.5.0"] as const;

type Native = { [k: string]: JsonValue };
function natives(stream: string, version: string): Native[] {
  const parsed = JsonValue.parse(JSON.parse(readFileSync(join(FIXTURES, `${stream}.${version}.native.json`), "utf8")));
  if (!Array.isArray(parsed)) throw new Error("a fixture is an array of events");
  return parsed.map((e) => {
    if (e === null || typeof e !== "object" || Array.isArray(e)) throw new Error("an event is an object");
    return e;
  });
}

function run(events: readonly JsonValue[], hostCompletion: boolean): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk", ...(hostCompletion ? { hostCompletion: true } : {}) });
  const out: AgEvent[] = [];
  for (const e of events) out.push(...n.push(structuredClone(e)));
  if (hostCompletion) out.push(...n.push({ type: "__host_complete__" }));
  out.push(...n.flush());
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out;
}

function perPush(events: readonly JsonValue[], hostCompletion: boolean): string[][] {
  const n = createAdkNormalizer({ invokeId: "adk", ...(hostCompletion ? { hostCompletion: true } : {}) });
  return events.map((e) => texts(n.push(structuredClone(e))));
}

const texts = (out: readonly AgEvent[]): string[] => out.flatMap((e) => (e.type === "text.delta" && typeof e.delta === "string" ? [e.delta] : []));
const isObject = (v: JsonValue | undefined): v is { [k: string]: JsonValue } => v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v);
const recordOf = (e: Native): { [k: string]: JsonValue } | undefined => {
  const metadata = e["customMetadata"];
  if (!isObject(metadata)) return undefined;
  const response = metadata["a2a:response"];
  return isObject(response) ? response : undefined;
};
/** ADK's aggregate of a relayed artifact: partial:false and an explicit turnComplete:false on an artifact-update record. */
const isAdkAggregate = (e: Native): boolean => recordOf(e)?.["kind"] === "artifact-update" && e["partial"] === false && e["turnComplete"] === false;
const aggregateIndexes = (events: readonly Native[]): number[] => events.flatMap((e, i) => (isAdkAggregate(e) ? [i] : []));

/** Each relay stream's text deltas, the same at both versions and in both host modes. */
const EXPECTED: { readonly [stream: string]: readonly string[] } = {
  "agent-adkpartial": ["Hel", "lo", "Done."],
  "agent-adkpartial-replace": ["Hel", "Bye", "Done."],
  "agent-after-append-last": ["Hel", "lo", "Hello", "Done."],
  "agent-after-replace-last": ["Hel", "Bye", "Bye", "Done."],
  "agent-empty": ["Hel", "Done."],
  "agent-message-task": ["Hel", "Hel", "Done."],
  "agent-message-task-hello": ["Hel", "lo", "Hello", "Done."],
  "agent-message-twice": ["Hel", "lo", "Hello", "Done."],
  "agent-more": ["Hel", "lo", "Done."],
  "agent-more-parallel": ["Hel", "lo", "Done."],
  "agent-newart": ["Hel", "Bye", "X", "y", "Done."],
  "agent-newtext": ["Hel", "Bye", "Done."],
  "agent-otherart": ["Hel", "Bye", "Done."],
  "agent-othertext": ["Hel", "Working on it", "Done."],
  "agent-replace": ["Hel", "Bye", "Done."],
  "agent-replace-parallel": ["Hel", "Bye", "Done."],
  "agent-reseed": ["Hel", "X", "HelX!", "Done."],
  "agent-same": ["Hel", "Done."],
  "agent-same-nofinal": ["Hel"],
  "agent-same-parallel": ["Hel", "Done."],
  "agent-status-between": ["Hel", "Thinking", "lo", "Done."],
  "agent-task": ["Hel", "lo", "Hello", "Done."],
  "agent-task-diverge": ["Hel", "lo", "Help me", "Done."],
  "agent-task-twice": ["Hel", "lo", "Hello", "Done."],
  "agent-twoart": ["Hel", "Sky", "Done."],
  "citation-chunk": ["Hel", "Done."],
  "custom-metadata-chunk": ["Hel", "Done."],
  "custom-metadata-relay-prefix": ["Hel", "Done."],
  "data-part": ["Hel", "{\"n\":1}", "Done."],
  "data-part-nomsg": ["Hel", "{\"n\":1}", "Done."],
  "end-of-kept": ["Searching. Done.", "Done."],
  "file-final-then-append": ["Hel", "Mid.", "X", "Done."],
  "file-last-then-append": ["Hel", "X", "Done."],
  "file-part": ["Hel", "Hel", "Done."],
  "file-part-append-marked": ["Hel", "A", "XX", "Done."],
  "file-part-nomsg": ["Hel", "Done."],
  "marked-append": ["Hel", "XX", "lo", "Done."],
  "marked-task": ["Hel", "Hel", "lo", "Done."],
  "marked-replace-unequal": ["Hello", "By", "Done."],
  "message-same-append-last": ["Hel", " world", "Done."],
  "message-tail-append": ["Hel", "lo", "!", "Done."],
  "message-tail-append-last": ["Hel", "lo", " world", "Done."],
  "no-message": ["Hel", "Done."],
  "otherart-nomsg": ["Hel", "Bye", "Done."],
  "replace-last-after-message": ["Hel", "Hel", "Done."],
  "replace-last-message-append-last": ["Hel", "Hel", "Hel", "Done."],
  "replace-then-message": ["Hel", "Bye", "Done."],
  "restart-after-message": ["Hel", "Bye", "XX", "!", "Done."],
  "status-after-message": ["Hello", "T", "Done."],
  "status-between-final": ["The answer is 42.", "Finalizing", " Done.", "Done."],
  "status-last-other-replace": ["Hel", "T", "lo", "lo", "Done."],
  "status-task-grown": ["Hel", "Thinking", "lo", "Done."],
  "status-two-tasks": ["Hel", "Thinking", "lo", "Hello", "Done."],
  "task-append-replace-last": ["Hel", "Q", "Hel", "Done."],
  "task-clears-aggregation": ["Hel", "lo", "XX", "!", "Done."],
  "task-status-append": ["Hel", "Thinking", "lo", "Hello", "Thinking", "Done."],
  "task-status-final-twice": ["Hel", "Thinking", "Done.", "Bye", "Thinking", "End."],
  "task-status-then-message": ["Hel", "Thinking", "Done."],
  "task-status-twice": ["Hel", "Thinking", "Hel", "Still thinking", "Done."],
  "task-then-append-message": ["Hel", "lo", "Done."],
  "thought-chunk": ["Hel", "Hel", "Done."],
  "twin-order": ["Hel", "Zed", "w", "w2", "Done.", "w3", "Done."],
  "twin-parallel": ["Hel", "Zed", "Done.", "Done."],
  "two-agents-prefix": ["Hel", "Hello from B", "Done."],
  "two-agents-same": ["Hel", "Hel", "Done."],
  "two-agents-same-ids": ["Hel", "Hel", "Hel", "Done."],
  "two-artifact-message-replace": ["Hel", "Sky", "Bye"],
  "two-artifact-tasks": ["Hel", "Sky", "Hel", "Sky", "Done."],
  "two-artifacts-same-text": ["Hel", "He", "l", "lo", "Done."],
  // Current output, as before this change: ADK aggregates one artifact id across two tasks, the facet follows each task apart, and the aggregate renders again.
  "two-tasks-append-last": ["Hel", "Hello", "HelHello", "Done."],
  "two-tasks-equal-text": ["Hel", "Bye", "Hel", "Hel", "Done."],
  "two-tasks-one-artifact": ["Hello", "Hel", "lo", "Hello", "Done."],
  "user-agent-parallel": ["Hel", "Q", "Done."],
  "user-empty": ["Hel", "Done."],
  "user-more": ["Hel", "Hel", "lo", "Done."],
  "user-other": ["Hel", "Hello", "Done."],
  "user-replace-twice": ["Hel", "Q", "Bye", "Done."],
  "user-same": ["Hel", "Hel", "Done."],
};
/** The streams whose text deltas depend on the host-completion event. */
const BY_MODE: { readonly [stream: string]: { readonly withoutHost: readonly string[]; readonly withHost: readonly string[] } } = {
  "status-user-final": { withoutHost: ["Done", "Q", "Done."], withHost: ["Done", "Q", "."] },
  "user-replace-last": { withoutHost: ["Hel", "Hel", "Hello", "Done."], withHost: ["Hel", "Hel", "lo", "Done."] },
};

describe("createAdkNormalizer — ADK's aggregate of a relayed artifact renders once where the facet followed ADK's aggregation", () => {
  for (const hostCompletion of [false, true]) {
    describe(hostCompletion ? "with the host-completion event" : "without the host-completion event", () => {
      for (const [stream, expected] of Object.entries(EXPECTED)) {
        for (const version of VERSIONS) {
          it(`${stream} at ${version}: ${JSON.stringify(expected)}`, () => {
            const out = run(natives(stream, version), hostCompletion);
            expect(texts(out)).toEqual(expected);
          });
        }
      }
      for (const [stream, byMode] of Object.entries(BY_MODE)) {
        const expected = hostCompletion ? byMode.withHost : byMode.withoutHost;
        for (const version of VERSIONS) {
          it(`${stream} at ${version}: ${JSON.stringify(expected)}`, () => {
            expect(texts(run(natives(stream, version), hostCompletion))).toEqual(expected);
          });
        }
      }
    });
  }

  it("agent-same: ADK's aggregate after the restating Message renders nothing", () => {
    for (const version of VERSIONS) {
      for (const hostCompletion of [false, true]) {
        const events = natives("agent-same", version);
        const pushes = perPush(events, hostCompletion);
        expect(pushes[events.findIndex(isAdkAggregate)]).toEqual([]);
        expect(texts(run(events, hostCompletion))).toEqual(["Hel", "Done."]);
      }
    }
  });

  it("every aggregate that equals its artifact's aggregation renders nothing: a marked chunk left out, a chunk that restarts it, a Task that ends it, two artifacts, two same-named agents, a status between chunks, a data part relayed as text", () => {
    const streams = ["agent-adkpartial", "agent-adkpartial-replace", "marked-append", "marked-replace-unequal", "restart-after-message", "task-clears-aggregation", "two-artifacts-same-text", "agent-twoart", "twin-parallel", "twin-order", "status-after-message", "message-tail-append", "data-part", "agent-more", "user-more"];
    for (const version of VERSIONS) {
      for (const stream of streams) {
        for (const hostCompletion of [false, true]) {
          const events = natives(stream, version);
          const pushes = perPush(events, hostCompletion);
          const aggregates = aggregateIndexes(events);
          expect(aggregates.length, stream).toBeGreaterThan(0);
          expect(aggregates.map((i) => pushes[i]), `${stream} ${version}`).toEqual(aggregates.map(() => []));
        }
      }
    }
  });

  it("an aggregate that equals no followed aggregation is read as any repeat is: one with a non-text part, and a host that drops partial events", () => {
    for (const version of VERSIONS) {
      for (const hostCompletion of [false, true]) {
        const filePart = natives("file-part-nomsg", version);
        expect(filePart.find(isAdkAggregate)?.["content"]).toMatchObject({ parts: [{ text: "Hel" }, { fileData: {} }] });
        expect(texts(run(filePart, hostCompletion))).toEqual(["Hel", "Done."]);
        const dropped = (stream: string) => natives(stream, version).filter((e) => e["partial"] !== true);
        expect(texts(run(dropped("no-message"), hostCompletion))).toEqual(["Hel", "Done."]);
        expect(texts(run(dropped("agent-same"), hostCompletion))).toEqual(["Hel", "Hel", "Done."]);
        // A replacing last chunk, a Message, then an appended last chunk: each renders.
        expect(texts(run(dropped("replace-last-message-append-last"), hostCompletion))).toEqual(["Hel", "Hel", "Hel", "Done."]);
      }
    }
  });

  it("an aggregate that holds a thought part is read as any repeat is", () => {
    // thought-chunk: the peer's chunk holds a thought part and a text part; ADK's aggregate holds both.
    for (const version of VERSIONS) {
      for (const hostCompletion of [false, true]) {
        const events = natives("thought-chunk", version);
        const aggregate = events.findIndex(isAdkAggregate);
        expect(events[aggregate]?.["content"]).toMatchObject({ parts: [{ thought: true, text: "hm" }, { text: "Hel" }] });
        expect(perPush(events, hostCompletion)[aggregate]).toEqual(["Hel"]);
      }
    }
  });

  it("restatements are read as before (stated limit): a later restatement of restated text, and a restatement after the artifact's last chunk, render it again", () => {
    for (const version of VERSIONS) {
      for (const hostCompletion of [false, true]) {
        expect(texts(run(natives("agent-message-task", version), hostCompletion))).toEqual(EXPECTED["agent-message-task"]);
        expect(texts(run(natives("agent-after-append-last", version), hostCompletion))).toEqual(EXPECTED["agent-after-append-last"]);
        expect(texts(run(natives("file-part", version), hostCompletion))).toEqual(EXPECTED["file-part"]);
      }
    }
  });

  it("a later Message that is only an end of earlier relayed text renders", () => {
    for (const version of VERSIONS) {
      for (const hostCompletion of [false, true]) {
        const events = natives("end-of-kept", version);
        const pushes = perPush(events, hostCompletion);
        const messages = events.flatMap((e, i) => (recordOf(e)?.["kind"] === "message" ? [i] : []));
        expect(messages.map((i) => pushes[i]).at(-1)).toEqual(["Done."]);
      }
    }
  });

  it("without the host-completion event, ADK's aggregate that carries usage opens the next turn, where its usage is reported", () => {
    // agent-same with a usage report on the peer's chunk: ADK copies the
    // chunks' usage into its aggregate (a2a_remote_agent_run_processor
    // updateAggregation, agg.usage).
    const usage = { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 };
    for (const version of VERSIONS) {
      const events = natives("agent-same", version).map((e): Native => (e["partial"] === true || isAdkAggregate(e) ? { ...e, usageMetadata: usage } : e));
      const out = run(events, false);
      expect(texts(out)).toEqual(["Hel", "Done."]);
      const done = out.findIndex((e) => e.type === "turn.done");
      const closed = out[done];
      const after = out.slice(done + 1);
      expect(after.some((e) => "turnId" in e && closed !== undefined && "turnId" in closed && e.turnId === closed.turnId && e.type !== "state.delta")).toBe(false);
      expect(JSON.stringify(after)).toContain('"outputTokens":2');
    }
  });

  it("without the host-completion event, ADK's aggregate that carries a metadata entry beyond the relay's four, or citations, opens the next turn rather than stay on the closed one", () => {
    // The peer's chunk carries an entry ADK merges into its aggregate: "note", or "a2a:note" (not
    // one of the relay's a2a:request, a2a:response, a2a:task_id and a2a:context_id), or citations.
    const cases = [
      { stream: "custom-metadata-chunk", has: (a: Native) => isObject(a["customMetadata"]) && Object.hasOwn(a["customMetadata"], "note") },
      { stream: "custom-metadata-relay-prefix", has: (a: Native) => isObject(a["customMetadata"]) && Object.hasOwn(a["customMetadata"], "a2a:note") },
      { stream: "citation-chunk", has: (a: Native) => isObject(a["citationMetadata"]) },
    ];
    for (const version of VERSIONS) {
      for (const { stream, has } of cases) {
        const events = natives(stream, version);
        const aggregate = events.find(isAdkAggregate);
        expect(aggregate !== undefined && has(aggregate), stream).toBe(true);
        const out = run(events, false);
        expect(texts(out), stream).toEqual(["Hel", "Done."]);
        const done = out.findIndex((e) => e.type === "turn.done");
        expect(out.slice(done + 1).some((e) => e.type === "content.block" && "turnId" in e && e.turnId === out[done]?.turnId), stream).toBe(false);
        const reducer = new Reducer();
        for (const e of out) reducer.push(e);
        expect(reducer.needsResync, stream).toBe(false);
      }
    }
  });

  it("without the host-completion event, ADK's aggregate that carries grounding opens the next turn, where its source is reported", () => {
    // agent-same with grounding on the peer's chunk: ADK keeps the chunks' grounding on its
    // aggregate (a2a_remote_agent_run_processor updateAggregation, agg.grounding).
    const grounding = { groundingChunks: [{ web: { uri: "https://example.com", title: "example" } }] };
    for (const version of VERSIONS) {
      const events = natives("agent-same", version).map((e): Native => (e["partial"] === true || isAdkAggregate(e) ? { ...e, groundingMetadata: grounding } : e));
      const out = run(events, false);
      expect(texts(out)).toEqual(["Hel", "Done."]);
      const done = out.findIndex((e) => e.type === "turn.done");
      const closed = out[done];
      const sources = out.slice(done + 1).filter((e) => e.type === "source");
      expect(sources.length).toBeGreaterThan(0);
      expect(sources.some((e) => "turnId" in e && closed !== undefined && "turnId" in closed && e.turnId === closed.turnId)).toBe(false);
    }
  });
});
