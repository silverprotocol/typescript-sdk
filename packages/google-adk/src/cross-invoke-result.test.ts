/**
 * A tool result for a call an earlier invoke opened (spec §5.0 INV-XINV).
 *
 * When a run pauses on a credential request or a confirmation, ADK's resume
 * processors re-run the original call in the resuming invoke and yield its
 * response there, carrying the earlier invoke's call id. That invoke has no
 * `tool.start` for the id, so the result is a cross-invoke one: exactly one
 * `tool.done` without `more:true`, in a turn this invoke opened, with a
 * `messageId` no other message of the thread uses (`<turnId>:<toolCallId>:result`),
 * so the result lands in its own `role:"tool"` message. A result for a call this
 * invoke opened, and a null-id response the facet resolves to a call it minted,
 * keep the call's message as before.
 *
 * The two-invoke pairs follow the shapes `@google/adk` 2.4.0 yields live: a
 * credential pause also yields the tool's own interim result in the pausing
 * invoke, so that pair folds to one call and two results; a confirmation pause
 * runs no tool before the answer, so that pair folds to one call and one result.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer, reduce } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
type Ev = { type: string; [k: string]: unknown };
type Block = { type: string; toolCallId?: string; [k: string]: unknown };
type Msg = { id: string; role: string; turnId?: string; content: Block[] };

const SECRET = "SECRET-LEAF";
const CALL = "call_1";

/** An OAuth2 credential with secret and non-secret members, in either spelling. */
const cred = (spelling: "camel" | "snake"): Obj =>
  spelling === "camel"
    ? { authType: "oauth2", oauth2: { clientId: "cid-1", clientSecret: `${SECRET}-cs`, accessToken: `${SECRET}-at` } }
    : { auth_type: "oauth2", oauth2: { client_id: "cid-1", client_secret: `${SECRET}-cs`, access_token: `${SECRET}-at` } };

const agentEvent = (invocationId: string, role: "model" | "user", parts: JsonValue[], extra: Obj = {}): Obj => ({
  invocationId,
  author: "agent",
  content: { role, parts },
  ...extra,
});
const finalText = (invocationId: string): Obj => agentEvent(invocationId, "model", [{ text: "Done." }], { finishReason: "STOP" });

function drive(natives: Obj[], opts: { invokeId: string; host?: boolean }): Ev[] {
  const n = createAdkNormalizer({ invokeId: opts.invokeId, ...(opts.host === true ? { hostCompletion: true } : {}) });
  return [
    ...natives.flatMap((e) => n.push(e)),
    ...(opts.host === true ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : []),
    ...n.flush(),
  ] as Ev[];
}

const of = (out: Ev[], type: string, id = CALL): Ev[] => out.filter((e) => e.type === type && e.toolCallId === id);
const turnStarts = (out: Ev[]): string[] => out.filter((e) => e.type === "turn.start").map((e) => e.turnId as string);
const messageStarts = (out: Ev[]): string[] => out.filter((e) => e.type === "message.start").map((e) => e.id as string);
const messagesOf = (out: Ev[]): Msg[] => reduce(out as AgEvent[]).result.messages as unknown as Msg[];
const blocksFor = (msgs: Msg[], type: string, id = CALL): Array<{ msg: Msg; block: Block }> =>
  msgs.flatMap((msg) => msg.content.filter((b) => b.type === type && b.toolCallId === id).map((block) => ({ msg, block })));

/** The one cross-invoke result in `out`: its tool.done, checked against INV-XINV. */
function expectCrossInvokeResult(out: Ev[]): Ev {
  expect(of(out, "tool.start"), "no tool.start for the earlier invoke's call").toEqual([]);
  const done = of(out, "tool.done");
  expect(done, "exactly one tool.done for the call").toHaveLength(1);
  const td = done[0]!;
  expect(td.more).toBeUndefined();
  expect(turnStarts(out), "its turn was opened by this invoke").toContain(td.turnId);
  expect(td.messageId).toBe(`${td.turnId as string}:${CALL}:result`);
  expect(messageStarts(out), "no other message of the invoke uses its message id").not.toContain(td.messageId);
  for (const e of out) expect(AgEvent.safeParse(e).success, `${e.type} parses`).toBe(true);
  return td;
}

// ── the plant: the resuming invoke alone, as a fresh normalizer sees it ──────

describe("a result for a call no tool.start of this invoke opened", () => {
  const response = (spelling: "camel" | "snake"): Obj => ({ result: cred(spelling), note: "kept" });
  const plant = (spelling: "camel" | "snake", author: "user" | "agent"): Obj[] => [
    { invocationId: "inv-2", author, content: { role: "user", parts: [{ functionResponse: { id: CALL, name: "read_mail", response: response(spelling) } }] } },
    finalText("inv-2"),
  ];

  for (const spelling of ["camel", "snake"] as const)
    for (const author of ["user", "agent"] as const)
      for (const host of [false, true])
        it(`${spelling} credential spelling, author ${author}, hostCompletion ${host ? "on" : "off"}: one tool.done in its own role:"tool" message, content as pushed`, () => {
          const out = drive(plant(spelling, author), { invokeId: "i2", host });
          const td = expectCrossInvokeResult(out);
          expect(td.outcome).toBe("ok");
          expect(td.content).toEqual([{ type: "data", name: "read_mail", data: response(spelling) }]);
          expect(out.some((e) => e.type === "ext.google.unparsed" || e.type === "error")).toBe(false);

          const folded = reduce(out as AgEvent[]);
          expect(folded.needsResync).toBe(false);
          const results = blocksFor(folded.result.messages as unknown as Msg[], "tool-result");
          expect(results).toHaveLength(1);
          expect(results[0]!.msg).toMatchObject({ id: td.messageId, role: "tool", turnId: td.turnId });
          expect(results[0]!.msg.content).toHaveLength(1);
        });
});

// ── controls: a result whose call this invoke opened keeps the call's message ─

describe("results for calls this invoke opened carry no messageId", () => {
  it("a real id the invoke's own functionCall opened", () => {
    const out = drive(
      [
        agentEvent("inv-1", "model", [{ functionCall: { id: CALL, name: "read_mail", args: {} } }]),
        agentEvent("inv-1", "user", [{ functionResponse: { id: CALL, name: "read_mail", response: { ok: true } } }]),
        finalText("inv-1"),
      ],
      { invokeId: "i1" },
    );
    expect(of(out, "tool.start")).toHaveLength(1);
    const done = of(out, "tool.done");
    expect(done).toHaveLength(1);
    expect(Object.hasOwn(done[0]!, "messageId")).toBe(false);
    const results = blocksFor(messagesOf(out), "tool-result");
    expect(results).toHaveLength(1);
    expect(results[0]!.msg.role).toBe("assistant");
  });

  it("a null-id response resolved to the call the facet minted for a null-id functionCall", () => {
    const out = drive(
      [
        agentEvent("inv-1", "model", [{ functionCall: { name: "read_mail", args: {} } }]),
        agentEvent("inv-1", "user", [{ functionResponse: { name: "read_mail", response: { ok: true } } }]),
        finalText("inv-1"),
      ],
      { invokeId: "i1" },
    );
    const starts = out.filter((e) => e.type === "tool.start");
    expect(starts, "the facet minted the call (non-vacuity)").toHaveLength(1);
    const minted = starts[0]!.toolCallId as string;
    const done = of(out, "tool.done", minted);
    expect(done).toHaveLength(1);
    expect(Object.hasOwn(done[0]!, "messageId")).toBe(false);
    expect(blocksFor(messagesOf(out), "tool-result", minted)[0]!.msg.role).toBe("assistant");
  });
});

// ── two invokes on one thread: one Normalizer each, folded alone and together ─

/** Invoke 1 of a credential pause, as @google/adk 2.4.0 yields it. */
const credentialInvoke1: Obj[] = [
  agentEvent("inv-1", "model", [{ functionCall: { id: CALL, name: "read_mail", args: {} } }], { finishReason: "STOP" }),
  agentEvent(
    "inv-1",
    "user",
    [
      {
        functionCall: {
          id: "adk-cred-1",
          name: "adk_request_credential",
          args: { function_call_id: CALL, auth_config: { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" } },
        },
      },
    ],
    { longRunningToolIds: ["adk-cred-1"] },
  ),
  agentEvent("inv-1", "user", [{ functionResponse: { id: CALL, name: "read_mail", response: { status: "pending auth" } } }], {
    actions: { requestedAuthConfigs: { [CALL]: { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" } } },
  }),
];
/** Invoke 1 of a confirmation pause: the tool has not run. */
const confirmationInvoke1: Obj[] = [
  agentEvent("inv-1", "model", [{ functionCall: { id: CALL, name: "delete_file", args: { path: "/scratch/old.txt" } } }], { finishReason: "STOP" }),
  agentEvent(
    "inv-1",
    "user",
    [
      {
        functionCall: {
          id: "adk-conf-1",
          name: "adk_request_confirmation",
          args: { originalFunctionCall: { id: CALL, name: "delete_file", args: { path: "/scratch/old.txt" } }, toolConfirmation: { hint: "Approve?", confirmed: false } },
        },
      },
    ],
    { longRunningToolIds: ["adk-conf-1"], actions: { requestedToolConfirmations: { [CALL]: { hint: "Approve?", confirmed: false } }, skipSummarization: true } },
  ),
];
/** Invoke 2: the resume processor's re-run of the call, then the model's reply. */
const resumeInvoke2 = (name: string, response: Obj): Obj[] => [
  agentEvent("inv-2", "user", [{ functionResponse: { id: CALL, name, response } }]),
  finalText("inv-2"),
];

const PAIRS = [
  { label: "credential", invoke1: credentialInvoke1, invoke2: resumeInvoke2("read_mail", { messages: 1, note: "kept" }), results: 2 },
  { label: "confirmation", invoke1: confirmationInvoke1, invoke2: resumeInvoke2("delete_file", { deleted: true, note: "kept" }), results: 1 },
] as const;

describe("a resume pair across two invokes (one Normalizer per invoke, one thread)", () => {
  for (const pair of PAIRS)
    it(`${pair.label} pause: the resume's result lands in its own role:"tool" message; the combined fold holds one call and ${pair.results} result(s) for the id`, () => {
      const first = drive(pair.invoke1 as Obj[], { invokeId: "i1" });
      const second = drive(pair.invoke2 as Obj[], { invokeId: "i2" });

      // Invoke 1 opened the call and paused on the ask.
      expect(of(first, "tool.start")).toHaveLength(1);
      expect(first.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "paused" } });

      // Invoke 2: the cross-invoke result.
      const td = expectCrossInvokeResult(second);
      expect(turnStarts(first), "its turn id names no turn of invoke 1").not.toContain(td.turnId);
      expect(messageStarts(first), "its message id names no message of invoke 1").not.toContain(td.messageId);

      // Folded alone.
      for (const out of [first, second]) expect(reduce(out as AgEvent[]).needsResync).toBe(false);
      const alone = blocksFor(messagesOf(second), "tool-result");
      expect(alone).toHaveLength(1);
      expect(alone[0]!.msg).toMatchObject({ id: td.messageId, role: "tool", turnId: td.turnId });

      // Folded through one Reducer.
      const solo = new Reducer();
      for (const e of first) solo.push(e as AgEvent);
      const invoke1Turns = solo.result().turns;
      const r = new Reducer();
      for (const e of [...first, ...second]) r.push(e as AgEvent);
      expect(r.needsResync).toBe(false);
      const combined = r.result();
      expect(combined.turns.slice(0, invoke1Turns.length), "invoke 1's turn records are unchanged").toEqual(invoke1Turns);
      const msgs = combined.messages as unknown as Msg[];
      const calls = blocksFor(msgs, "tool-call");
      const results = blocksFor(msgs, "tool-result");
      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(pair.results);
      const own = results.filter((r) => r.msg.id === td.messageId);
      expect(own).toHaveLength(1);
      expect(own[0]!.msg).toMatchObject({ role: "tool", turnId: td.turnId });
      expect(own[0]!.msg.content).toHaveLength(1);
      // A credential pause's interim result stays where invoke 1 put it: on the call's message.
      const earlier = results.filter((r) => r.msg.id !== td.messageId);
      expect(earlier).toHaveLength(pair.results - 1);
      for (const { msg } of earlier) expect(msg.id).toBe(calls[0]!.msg.id);
    });
});
