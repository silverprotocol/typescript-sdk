/**
 * A relayed A2A Message whose content role is "user" is the peer's own text,
 * never the aggregate resend of the text the turn streamed. The engine-built
 * streams in e2e/fixtures/adk-a2a-relay: @google/adk's real RemoteA2AAgent,
 * run by InMemoryRunner, relaying a peer's stream (a task, an artifact chunk
 * "Hel", a peer Message or none, then the final status "Done."), at 2.4.0 and
 * at 2.5.0, where the Message is authored "user" and the RemoteA2AAgent
 * respectively. A Message is in the user role when its relay record says so:
 * a Message with no parts has no content, only that record. The peer's text renders whole and once, and ADK's own
 * aggregate of the artifact stays suppressed, at both.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

const FIXTURES = join(import.meta.dirname, "..", "..", "e2e", "fixtures", "adk-a2a-relay");
const STREAMS = ["user-other", "user-same", "user-empty", "no-message", "agent-same"] as const;
/** The streams whose relayed Message is in the user role: the only ones whose authorship differs between the versions. */
const USER_STREAMS = ["user-other", "user-same", "user-empty"] as const;
type Stream = (typeof STREAMS)[number];
const VERSIONS = ["2.4.0", "2.5.0"] as const;

type Native = { [k: string]: JsonValue };
function natives(stream: Stream, version: string): Native[] {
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
  // Without the host-completion event this line closes the turn on the
  // relayed Message (it carries turnComplete), and the agent's later events
  // land after that close: the fold resyncs in every stream with a peer
  // Message, whatever its role, at both authorships, as it did before. Only
  // the host-completion run is held to a clean fold here.
  if (hostCompletion) {
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  }
  return out;
}

const texts = (out: readonly AgEvent[]): string[] => out.flatMap((e) => (e.type === "text.delta" && typeof e.delta === "string" ? [e.delta] : []));

const contentOf = (e: Native): { [k: string]: JsonValue } | undefined => {
  const content = e["content"];
  return content !== null && typeof content === "object" && !Array.isArray(content) ? content : undefined;
};
const contentRole = (e: Native): unknown => contentOf(e)?.["role"];
/** The role of an event's relayed A2A Message record, when it has one. */
const recordRole = (e: Native): unknown => {
  const metadata = e["customMetadata"];
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const response = metadata["a2a:response"];
  if (response === null || typeof response !== "object" || Array.isArray(response) || response["kind"] !== "message") return undefined;
  return response["role"];
};

/** The same stream with the relayed user Message authored "user", as 2.4.0 yields it. */
const authoredAsUser = (events: readonly Native[]): Native[] =>
  events.map((e) => (recordRole(e) === "user" && e["author"] === "remote_helper" ? { ...e, author: "user" } : e));

const EXPECTED: Record<Stream, string[]> = {
  "user-other": ["Hel", "Hello", "Done."],
  "user-same": ["Hel", "Hel", "Done."],
  "user-empty": ["Hel", "Done."],
  "no-message": ["Hel", "Done."],
  "agent-same": ["Hel", "Hel", "Done."],
};

describe("createAdkNormalizer — a relayed A2A Message with role user is the peer's text, never the agent's aggregate", () => {
  it("the fixtures: the relayed user Message is authored \"user\" at 2.4.0 and by the RemoteA2AAgent at 2.5.0", () => {
    for (const stream of USER_STREAMS) {
      for (const [version, author] of [["2.4.0", "user"], ["2.5.0", "remote_helper"]] as const) {
        const relayed = natives(stream, version).filter((e) => recordRole(e) === "user");
        expect(relayed).toHaveLength(1);
        expect(relayed[0]).toMatchObject({ author, customMetadata: { "a2a:response": { kind: "message", role: "user" } } });
      }
    }
  });

  for (const hostCompletion of [false, true]) {
    describe(hostCompletion ? "with the host-completion event" : "without the host-completion event", () => {
      for (const stream of STREAMS) {
        for (const version of VERSIONS) {
          it(`${stream} at ${version}: emits the text deltas ${JSON.stringify(EXPECTED[stream])}`, () => {
            expect(texts(run(natives(stream, version), hostCompletion))).toEqual(EXPECTED[stream]);
          });
        }
      }
      for (const stream of USER_STREAMS) {
        it(`${stream}: the 2.5.0 stream emits byte-identically to the same stream authored as 2.4.0 authors it`, () => {
          const events = natives(stream, "2.5.0");
          const asUser = authoredAsUser(events);
          expect(JSON.stringify(asUser)).not.toBe(JSON.stringify(events));
          expect(JSON.stringify(run(events, hostCompletion))).toBe(JSON.stringify(run(asUser, hostCompletion)));
        });
      }
    });
  }

  it("per push, in both modes: the peer's Message emits its own text whole, and ADK's aggregate of the artifact emits none", () => {
    for (const stream of USER_STREAMS) {
      for (const [version, hostCompletion] of VERSIONS.flatMap((v) => [[v, false], [v, true]] as const)) {
        const n = createAdkNormalizer({ invokeId: "adk", ...(hostCompletion ? { hostCompletion: true } : {}) });
        const events = natives(stream, version);
        const perPush = events.map((e) => texts(n.push(structuredClone(e))));
        n.flush();
        const message = events.findIndex((e) => recordRole(e) === "user");
        const aggregate = events.findIndex((e) => e["partial"] === false && contentRole(e) === "model" && e["turnComplete"] === false);
        expect(message).toBeGreaterThan(0);
        expect(aggregate).toBeGreaterThan(message);
        expect(perPush[message]).toEqual(stream === "user-other" ? ["Hello"] : stream === "user-same" ? ["Hel"] : []);
        expect(perPush[aggregate]).toEqual([]);
      }
    }
  });

  it("folded with the host-completion event: the peer's text whole, the agent's later chunk continuing its own text, and no second aggregate", () => {
    // user-other with a second artifact chunk "lo" after the peer's Message:
    // the agent's window reads "Hello" when ADK's aggregate "Hel" arrives.
    for (const version of VERSIONS) {
      const events = natives("user-other", version);
      const [chunk, message, aggregate, status] = events;
      if (chunk === undefined || message === undefined || aggregate === undefined || status === undefined) throw new Error("four events");
      const next = JsonValue.parse(JSON.parse(JSON.stringify(chunk).replaceAll('"Hel"', '"lo"').replace('"append":false', '"append":true')));
      const out = run([chunk, message, next, aggregate, status], true);
      const r = new Reducer();
      for (const e of out) r.push(e);
      const texts = r.result().messages.flatMap((m) => (m.content ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])));
      expect(texts).toEqual(["Hel", "Hello", "lo", "Done."]);
    }
  });

  it("a partial relayed user Message is read against the turn's streamed text, as before", () => {
    // ADK yields a relayed Message only as partial:false. One marked partial
    // (a host-rebuilt stream) streams into the window as any chunk does, so
    // ADK's later aggregate of the artifact stays suppressed.
    const events = natives("user-other", "2.5.0").map((e) =>
      recordRole(e) === "user" ? JsonValue.parse(JSON.parse(JSON.stringify({ ...e, partial: true }).replaceAll('"Hello"', '"X"'))) : e,
    );
    for (const hostCompletion of [false, true]) expect(texts(run(events, hostCompletion))).toEqual(["Hel", "X", "Done."]);
  });

  it("an agent-role relayed Message that repeats the streamed text is still read against it: no second render", () => {
    // Only a user-role Message is the peer's own text. The same stream with
    // ADK's aggregate removed: the agent's Message repeats what the artifact
    // streamed, and renders nothing new.
    for (const version of VERSIONS) {
      const events = natives("agent-same", version).filter(
        (e) => !(e["partial"] === false && contentRole(e) === "model" && e["turnComplete"] === false),
      );
      expect(events).toHaveLength(3);
      for (const hostCompletion of [false, true]) expect(texts(run(events, hostCompletion))).toEqual(["Hel", "Done."]);
    }
  });

  it("ADK's true aggregate stays suppressed even when relabelled role user: only a relayed Message is the peer's text", () => {
    // The aggregate ADK builds for the artifact carries that artifact's relay
    // record (kind artifact-update). Content role alone never takes an event
    // out of the agent's windows.
    const events = natives("no-message", "2.5.0").map((e) =>
      e["partial"] === false && contentRole(e) === "model" && e["turnComplete"] === false
        ? { ...e, content: { ...contentOf(e), role: "user" } }
        : e,
    );
    expect(events.filter((e) => contentRole(e) === "user")).toHaveLength(1);
    expect(texts(run(events, false))).toEqual(["Hel", "Done."]);
  });

  it("a role user event with no relay record is read against the turn's streamed text, as before", () => {
    // Only the facet's own relay read (the `a2a:response` record of a
    // Message) takes an event out of the window. Without that record, a
    // user-role event is read against the turn's streamed text, as before:
    // its text is taken as the window's resend.
    const base = { invocationId: "inv_relay", actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} } };
    const relayed = natives("user-other", "2.5.0");
    const message = relayed.find((e) => recordRole(e) === "user");
    if (message === undefined) throw new Error("no relayed Message");
    const { customMetadata: _record, ...unrelayed } = message;
    const feed: JsonValue[] = [
      { ...base, author: "remote_helper", content: { role: "model", parts: [{ text: "Hel" }] }, partial: true },
      { ...unrelayed, ...base },
    ];
    const withRecord: JsonValue[] = [feed[0] ?? null, { ...message, ...base }];
    expect(texts(run(withRecord, false))).toEqual(["Hel", "Hello"]);
    expect(texts(run(feed, false))).toEqual(["Hel", "lo"]);
  });
});
