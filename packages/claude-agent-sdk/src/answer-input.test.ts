// An answer counts for the pause of the input that it names.
import { approvalAskId, AgInputRefusedError, type AgHostWord } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudeGiven, type ClaudePause, createClaudeInput } from "./index.js";

/** The id of the question for the parked call. */
const PARKED = approvalAskId("t1", { pause: "s1", toolName: "mcp__app__pay", arguments: { amount: 5 } });
type Parked = Extract<ClaudePause, { type: "parked" }>;
const HOST: AgHostWord = { started: [] };
const pause = (more: Partial<Parked> = {}, name = "mcp__app__pay"): Parked => ({ type: "parked", sessionId: "s1", call: { id: "t1", name, input: { amount: 5 } }, inputIds: ["in1"], ...more });
/** As it came from a client: nothing says that it has the form. */
const wire = (inputs: object[]): ClaudeGiven[] => JSON.parse(JSON.stringify(inputs));
const says = (status: string, forInputId?: unknown, askId = PARKED): ClaudeGiven[] => wire([{ answers: [{ askId, status }], forInputId }]);
const yes = (forInputId?: unknown): ClaudeGiven[] => says("resolved", forInputId);
const picked = (forInputId: string): ClaudeGiven[] => [{ forInputId, results: [{ toolCallId: "t1", content: [{ type: "text", text: "picked" }] }] }];
const plain = createClaudeInput();
const own = createClaudeInput({ clientTools: ["mcp__app__pay"], clientCalls: true });

/** What the converter makes of the answers: the decision, or the codes of the refusal. */
function said(of: ClaudePause, given: ClaudeGiven[], host = HOST, converter = plain): string {
  try {
    const { native } = converter.answers(of, given, host);
    return native.type === "parked" ? native.hook.permissionDecision : native.type;
  } catch (error) {
    if (!(error instanceof AgInputRefusedError)) throw error;
    return error.refused.map(({ code, path }) => `${code} ${path.join(".")}`.trim()).join(", ");
  }
}
const OTHER = "not-open 0.forInputId, incomplete";
const NAMELESS = "malformed 0.forInputId, incomplete";

describe("an answer names the input whose run paused", () => {
  it("it counts if it names one of them", () => {
    expect(said(pause(), yes("in1"))).toBe("allow");
    for (const one of ["in0", "in1"]) expect(said(pause({ inputIds: ["in0", "in1"] }), yes(one))).toBe("allow");
  });
  it.each([["a later pause", {}], ["another session", { sessionId: "s2" }]])("it is refused for %s", (_, more) => {
    expect(said(pause({ inputIds: ["in2"], ...more }), yes("in1"))).toBe(OTHER);
    expect(said(pause({ inputIds: ["in2"], ...more }, "mcp__app__refund"), yes("in1"))).toBe(OTHER);
    expect(said(pause({ inputIds: ["in2"], ...more }), says("declined", "in1"))).toBe(OTHER);
  });
  it("one that names no input is malformed, also a no", () => {
    for (const odd of [undefined, 7, null, ["in1"], ""]) expect([said(pause(), yes(odd)), said(pause(), says("declined", odd))]).toEqual([NAMELESS, NAMELESS]);
  });
  it("the same for the result of a client's tool", () => {
    expect([said(pause(), picked("in1"), HOST, own), said(pause({ inputIds: ["in2"] }), picked("in1"), HOST, own)]).toEqual(["allow", OTHER]);
  });
  it("an input without answers and results names nothing", () => {
    expect(said(pause(), [...yes("in1"), {}, { answers: [] }, { answers: [], results: [] }])).toBe("allow");
    expect(said(pause(), [...yes("in1"), ...wire([{ answers: "x" }])])).toContain("malformed 1.forInputId");
  });
  it("of several inputs only the fitting one counts, and `check` says the same", () => {
    const both = [...yes("in1"), ...yes("in2")];
    expect(plain.check(pause({ inputIds: ["in2"] }), both, HOST)).toMatchObject({ refused: [{ path: [0, "forInputId"], code: "not-open" }], missing: [] });
    expect(plain.check(pause({ inputIds: ["in2"] }), yes("in1"), HOST).missing).toHaveLength(1);
  });
});

describe("a pause that was saved without its inputs", () => {
  const bare = [undefined, null, [], [""], [7], "in1"].map((inputIds) => Object.assign(pause(), { inputIds }));
  it("takes no yes and no result, and tells the app why", () => {
    for (const one of bare) {
      expect([said(one, yes("in1")), said(one, picked("in1"), HOST, own)]).toEqual([OTHER, OTHER]);
      expect(plain.check(one, yes("in1"), HOST).refused[0]?.reason).toContain("inputIds");
    }
  });
  it("still takes a no, and the app's own word", () => {
    for (const one of bare) {
      expect([said(one, says("declined", "in1")), said(one, says("cancelled", "in1")), said(one, says("declined"))]).toEqual(["deny", "deny", NAMELESS]);
      expect(said(one, [], { started: [], deny: [plain.openAsks(one)[0]?.key ?? ""] })).toBe("deny");
    }
  });
});

describe("the key of a pause", () => {
  const keyOf = (of: ClaudePause): string => plain.openAsks(of)[0]?.key ?? "";
  it("differs from pause to pause, and is the same after a restart", () => {
    const keys = [pause(), pause({ inputIds: ["in2"] }), pause({ sessionId: "s2" })].map(keyOf);
    expect(new Set(keys).size).toBe(3);
    expect(keyOf(structuredClone(pause()))).toBe(keys[0]);
  });
  it("the app's own word counts by it, and by no other key", () => {
    const resumed = pause({ resumedWith: plain.answers(pause(), yes("in1"), HOST).native });
    expect(said(resumed, [], { started: [keyOf(resumed)] })).toBe("deny");
    expect(said(resumed, [], { started: ["s1/t1"] })).toBe("not-open host.started.0, incomplete");
  });
  it("a person who is asked again answers for the same input", () => {
    const resumed = pause({ resumedWith: plain.answers(pause(), yes("in1"), HOST).native });
    const { native } = plain.askAgain(resumed, [keyOf(resumed)]);
    expect(native).toMatchObject({ inputIds: ["in1"] });
    const askId = plain.openAsks(native)[0]?.ask.askId ?? "";
    expect([said(native, says("resolved", "in1", askId)), said(native, says("resolved", "in2", askId)), said(native, yes("in1"))]).toEqual(["allow", OTHER, "not-open 0.answers.0.askId, incomplete"]);
  });
});

it("three pauses in a row: each takes the answer for its own input, and none before or after it", () => {
  // The run of `in1` pauses. The answer comes with `in2`, whose run pauses again, and so on.
  const pauses = ["in1", "in2", "in3"].map((id) => structuredClone(pause({ inputIds: [id] })));
  const table = pauses.map((one) => ["in1", "in2", "in3"].map((id) => said(one, yes(id))));
  expect(table).toEqual([["allow", OTHER, OTHER], [OTHER, "allow", OTHER], [OTHER, OTHER, "allow"]]);
});
