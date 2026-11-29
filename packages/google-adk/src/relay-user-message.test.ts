/**
 * A relayed A2A Message whose content role is "user" is the peer's own text,
 * never the relaying agent's aggregate resend. The engine-built streams in
 * e2e/fixtures/adk-a2a-relay: @google/adk's real RemoteA2AAgent, run by
 * InMemoryRunner, relaying a peer's stream (a task, an artifact chunk "Hel",
 * a peer Message or none, then the final status "Done."), at 2.4.0 and at
 * 2.5.0. A Message is in the user role when its relay record says so: a
 * Message with no parts has no content, only that record. Between the two versions the only non-random difference is that
 * Message's author: "user" at 2.4.0, the RemoteA2AAgent at 2.5.0
 * (a2a/event_converter_utils.js messageToAdkEvent). The facet keys the
 * Message's windows as "user" at both, so the peer's text renders whole and
 * once and ADK's true aggregate of the artifact stays suppressed.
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
  const r = new Reducer();
  for (const e of out) r.push(e);
  expect(r.needsResync).toBe(false);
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
          it(`${stream} at ${version}: ${JSON.stringify(EXPECTED[stream])}`, () => {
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

  it("an error on the relayed user Message is its own in-band error source, as at 2.4.0: it is not folded into the agent's earlier partial error", () => {
    // A peer's metadata can carry errorCode/errorMessage on any relayed event.
    // A non-partial error that repeats its source's earlier partial error is
    // that error's repeat; the peer's Message is not the agent's source.
    const failed = { errorCode: "PEER_FAILED", errorMessage: "The peer failed." };
    for (const stream of ["user-other", "user-empty"] as const) {
      const events = natives(stream, "2.5.0").map((e, i) => (recordRole(e) === "user" || i === 0 ? { ...e, ...failed } : e));
      expect(events[0]).toMatchObject({ partial: true, author: "remote_helper" });
      for (const hostCompletion of [false, true]) {
        const out = run(events, hostCompletion);
        expect(JSON.stringify(out)).toBe(JSON.stringify(run(authoredAsUser(events), hostCompletion)));
        expect(out.filter((e) => e.type === "error")).toHaveLength(2);
      }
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

  it("a role user event with no relay record keeps its author's windows", () => {
    // Only the facet's own relay read (the `a2a:response` record of a
    // Message in the user role) keys an event as "user". Without that record, a user-role
    // event of the agent's author is read against the agent's window, as
    // before: its text is taken as the window's resend.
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
