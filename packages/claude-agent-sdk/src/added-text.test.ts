// What Claude Code writes for the model: a client learns that it came, not what it says.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const message = (more: Json, text: JsonValue = "PLANTED"): Json => ({ type: "user", message: { role: "user", content: text }, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const sent = (native: Json, options: Parameters<typeof createClaudeNormalizer>[0] = {}) => {
  const n = createClaudeNormalizer(options);
  const evs = [...n.push(native), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success).toBe(true);
  return evs;
};

describe("a message that Claude Code writes for the model", () => {
  it("says that it came, and nothing of its text", () => {
    for (const text of ["PLANTED", [{ type: "text", text: "PLANTED" }]]) {
      const evs = sent(message({ isSynthetic: true, timestamp: "t", later_member: "PLANTED" }, text));
      expect(evs).toEqual([{ type: "ext.anthropic.frame", seq: 0, kind: "user", frame: { type: "user", message: { role: "user" }, uuid: "u1", session_id: "s1", parent_tool_use_id: null, isSynthetic: true, timestamp: "t" } }]);
    }
  });
  const u: Json = { uuid: "u1", session_id: "s1", parent_tool_use_id: null, isSynthetic: true };
  const odd: [string, Json][] = [
    ["no message", { type: "user", ...u, text: "PLANTED" }],
    ["a message that is a text", { type: "user", ...u, message: "PLANTED" }],
    ["content of a later kind", message({ isSynthetic: true }, [{ type: "a_later_kind", value: "PLANTED" }])],
    ["a later type", { type: "a_later_type", ...u, text: "PLANTED" }],
    ["a later system message", { type: "system", subtype: "a_later_kind", ...u, text: "PLANTED" }],
    ["a system message of today", { type: "system", subtype: "status", status: null, ...u, text: "PLANTED" }],
    ["a stream event", { type: "stream_event", ...u, event: { type: "a_later_event", text: "PLANTED" } }],
    ["an answer nobody can read", { type: "assistant", ...u, message: "PLANTED" }],
    ["no type", { ...u, text: "PLANTED" }],
    ["a text where an id belongs", message({ isSynthetic: true, uuid: "PLANTED text" })],
    ["a path where an id or a time belongs", message({ isSynthetic: true, session_id: "/srv/PLANTED", timestamp: "/srv/PLANTED" })],
    ["a path as the kind", { type: "system", subtype: "/srv/PLANTED", ...u }],
    ["a mark that says something", message({ isSynthetic: "/srv/PLANTED", isReplay: "PLANTED" })],
    ["the other names of the mark", message({ isMeta: true, isCompactSummary: true })],
    ["the mark inside the message", { ...message({}), message: { role: "user", content: "PLANTED", isSynthetic: true } }],
  ];
  it.each(odd)("stays silent about its text in any form: %s", (_, native) => {
    const evs = sent(native);
    expect(evs).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain("PLANTED");
  });
  it("stays silent in a list of messages too, and leaves the others as they are", () => {
    const n = createClaudeNormalizer();
    const wire = JSON.stringify(n.push([message({ isSynthetic: true }), [message({ isSynthetic: true })]]));
    expect(wire).toContain("ext.anthropic.unparsed");
    expect(wire).not.toContain("PLANTED");
  });
  it("a mark that cannot be read counts as one", () => {
    for (const isSynthetic of ["yes", 1, {}]) expect(JSON.stringify(sent(message({ isSynthetic })))).not.toContain("PLANTED");
  });
  it("a message without the mark goes out as before", () => {
    const unmarked: Json[] = [{}, { isSynthetic: false }];
    for (const more of unmarked) expect(JSON.stringify(sent(message(more)))).toContain("PLANTED");
  });
  it("with the option the message goes out as Claude Code wrote it", () => {
    const native = message({ isSynthetic: true });
    expect(sent(native, { carryAgentInstructions: true })).toEqual([{ type: "ext.anthropic.frame", seq: 0, kind: "user", frame: native }]);
    expect(JSON.stringify(sent(native, { carryAgentInstructions: false }))).not.toContain("PLANTED");
    // @ts-expect-error the types take a boolean only
    expect(() => createClaudeNormalizer({ carryAgentInstructions: "yes" })).toThrow(UnsupportedOptionError);
  });
});
