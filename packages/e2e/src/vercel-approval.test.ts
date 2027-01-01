/**
 * An AI SDK run that waits for a person (SPEC §6 Pattern 4, §7), over streams the real SDK produced
 * (fixtures/vercel-approval, FIXTURES.md): each unanswered approval request is one `hitl.ask`, and the run closes
 * paused, never as success. The run that answers folds beside it, and its result lands on the call that waited.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, AgOutcome, Reducer, toWire, type AgPausedAsk, type JsonValue } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Part = { [k: string]: JsonValue };
const VERSIONS = ["6.0.0", "6.0.353", "7.0.130", "7.1.7"] as const;
const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/vercel-approval/${name}.json`, import.meta.url), "utf8")) as unknown;
const STREAMS = Object.fromEntries(VERSIONS.map((v) => [v, load(`ai-${v}`) as { [name: string]: Part[] }]));
const stream = (v: string, name: string): Part[] => STREAMS[v]![name] ?? [];
const run = (parts: readonly unknown[], invokeId = "a"): AgEvent[] => {
  const n = createVercelNormalizer({ invokeId, threadId: "t", carryErrorText: true });
  return [...parts.flatMap((p) => n.push(p)), ...n.flush()];
};
const asksOf = (evs: AgEvent[]) => evs.flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
const close = (evs: AgEvent[]) => evs.at(-1)!;
const pausedAsks = (evs: AgEvent[]): AgPausedAsk[] => {
  const c = close(evs);
  if (c.type !== "turn.done") return [];
  const outcome = AgOutcome.parse(c.outcome);
  return outcome.type === "paused" ? outcome.asks : [];
};
const frames = (evs: AgEvent[]) => evs.filter((e) => e.type === "ext.vercel.frame");
const requests = (parts: Part[]) => parts.filter((p) => p["type"] === "tool-approval-request");
const idOf = (p: Part) => p["approvalId"] as string;
const callOf = (p: Part) => (p["toolCall"] as Part)["toolCallId"] as string;
const fold = (...runs: AgEvent[][]) => {
  const r = new Reducer();
  for (const evs of runs) for (const e of evs) r.push(e);
  return { r, result: r.result() };
};
const REQUEST = (more: { [k: string]: unknown } = {}) => ({ type: "tool-approval-request", approvalId: "ap", toolCall: { type: "tool-call", toolCallId: "c", toolName: "x", input: {} }, ...more });
const CALL = { type: "tool-call", toolCallId: "c", toolName: "x", input: {} };
const OPEN = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
const FINISH = (finishReason = "tool-calls") => ({ type: "finish", finishReason, totalUsage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });

/** case → the calls that wait, and the close's finishReason. */
const WAITING: { [name: string]: [string[], string] } = {
  one: [["c1"], "paused"],
  three: [["c1", "c2", "c3"], "paused"],
  "beside-ran": [["c1"], "paused"],
  "after-ran": [["c1"], "paused"],
  "second-step": [["c1"], "paused"],
  "beside-frontend": [["c1"], "paused"],
  "reason-signed": [["c1"], "paused"],
  "provider-run": [["provider_call_1"], "paused"],
  length: [["c1"], "token_limit"],
  filtered: [["c1"], "safety_blocked"],
};

describe.each(VERSIONS)("ai %s: a run that waits for a person", (v) => {
  const cases = Object.keys(WAITING).filter((k) => stream(v, k).length > 0);

  it("covers every case this version can produce", () => {
    const absent = Object.keys(WAITING).filter((k) => !cases.includes(k));
    expect(absent).toEqual(v === "6.0.0" ? ["reason-signed", "provider-run"] : v === "6.0.353" ? ["reason-signed"] : []);
  });

  it.each(cases)("%s: one ask per request, then a paused close that names each", (name) => {
    const parts = stream(v, name);
    const evs = run(parts);
    const [calls, finishReason] = WAITING[name]!;
    const want = requests(parts).map((p) => ({ askId: idOf(p), kind: "approval", toolCallId: callOf(p), ...(p["reason"] !== undefined ? { reason: p["reason"] } : {}), ...(name === "provider-run" ? { metadata: { "vercel/providerExecuted": true } } : {}) }));
    expect(want.map((a) => a.toolCallId)).toEqual(calls);
    expect(asksOf(evs)).toMatchObject(want);
    expect(pausedAsks(evs)).toEqual(want);
    // The client's tool beside the question is no question: it stands beside the asks.
    const open = name === "beside-frontend" ? { openCalls: [{ toolCallId: expect.any(String) }] } : {};
    expect(close(evs)).toMatchObject({ type: "turn.done", finishReason, usage: { totalTokens: expect.any(Number) } });
    expect(close(evs)).not.toHaveProperty("finishReasonRaw");
    for (const a of asksOf(evs)) {
      const start = evs.findIndex((e) => e.type === "tool.start" && e.toolCallId === a.toolCallId);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(start).toBeLessThan(evs.indexOf(a));
      expect(a.turnId).toBe("turn_a_1");
    }
    for (const e of evs) expect(AgEvent.safeParse(toWire(e)).success, e.type).toBe(true);
    const { r, result } = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(result.turns.map((t) => t.outcome)).toEqual([{ type: "paused", asks: want, ...open }]);
  });

  it("no recorded stream that ends with a request unanswered closes as success", () => {
    let seen = 0;
    for (const [name, parts] of Object.entries(STREAMS[v]!)) {
      const answered = new Set(parts.filter((p) => p["type"] === "tool-approval-response").map(idOf));
      if (!requests(parts).some((p) => p["isAutomatic"] !== true && !answered.has(idOf(p)))) continue;
      seen++;
      const c = close(run(parts));
      expect(c.type === "turn.done" ? AgOutcome.parse(c.outcome).type : c.type, name).not.toBe("success");
    }
    expect(seen).toBeGreaterThanOrEqual(cases.length);
  });

  it("nobody is asked: a frontend tool waits for its result, and a request the host's policy answered closes as a success", () => {
    for (const [name, finishReason] of [["frontend-only", "paused"], ["policy-denied", "stop"], ["policy-approved", "stop"]] as const) {
      const parts = stream(v, name);
      if (parts.length === 0) continue;
      const evs = run(parts);
      expect(asksOf(evs), name).toEqual([]);
      expect(close(evs), name).toMatchObject({ type: "turn.done", outcome: name === "frontend-only" ? { type: "paused", asks: [], openCalls: [{ toolCallId: expect.any(String) }] } : { type: "success" }, finishReason });
      expect(frames(evs), name).toHaveLength(parts.filter((p) => /approval/.test(p["type"] as string)).length);
    }
  });

  it("a failed or cut-off reply keeps its own close where the SDK says so", () => {
    const failed = close(run(stream(v, "failed")));
    const cut = close(run(stream(v, "cut-off")));
    // ai 6.0.0 reports a failed reply, and every ai before 7.0.149 a cut-off one, as a plain finish("other").
    const other = { type: "turn.done", outcome: { type: "paused" }, finishReason: "other" };
    expect(failed).toMatchObject(v === "6.0.0" ? other : { type: "turn.error", message: "boom" });
    expect(cut).toMatchObject(v === "7.1.7" ? { type: "turn.abort", reason: "interrupted" } : other);
  });

  it.each(["one", "three", "beside-ran"].flatMap((n) => [`${n}.approve`, `${n}.mixed`]))("%s: the answer's run folds beside it, each result on the call that waited", (name) => {
    const first = run(stream(v, name.split(".")[0]!));
    const second = run(stream(v, name), "b");
    const { r, result } = fold(first, second);
    expect(r.needsResync).toBe(false);
    expect(asksOf(second)).toEqual([]);
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
    const waited = pausedAsks(first).map((a) => a.toolCallId);
    const results = result.messages.filter((m) => m.turnId === "turn_b_1").flatMap((m) => m.content.flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, b.outcome]] : [])));
    expect(results).toEqual(waited.map((id, i) => [id, name.endsWith("mixed") && i === 0 ? "denied" : "ok"]));
  });

  if (v !== "6.0.0")
    it("a tool the provider runs: its ask says so, a denial lands on it, and an approval comes back as a new call", () => {
      const first = run(stream(v, "provider-run"));
      expect(pausedAsks(first)).toMatchObject([{ toolCallId: "provider_call_1", metadata: { "vercel/providerExecuted": true } }]);
      const landed = (name: string) => {
        const { r, result } = fold(first, run(stream(v, name), "b"));
        expect(r.needsResync).toBe(false);
        return result.messages.filter((m) => m.turnId === "turn_b_1").flatMap((m) => m.content.flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, b.outcome]] : [])));
      };
      expect(landed("provider-run.deny")).toEqual([["provider_call_1", "denied"]]);
      expect(landed("provider-run.approve")).toEqual([["mcp_1", "ok"]]);
    });
});

describe("the request's signature", () => {
  it("is on no ask and nowhere in the stored record", () => {
    const parts = stream("7.1.7", "reason-signed");
    const signature = requests(parts)[0]!["signature"] as string;
    expect(signature.length).toBeGreaterThan(20);
    const evs = run(parts);
    expect(JSON.stringify([asksOf(evs), close(evs), fold(evs).result])).not.toContain(signature);
    expect(JSON.stringify(evs)).not.toContain(signature);
  });
});

describe("the signature of a request with no ask", () => {
  it("is left out of the frame; the rest of the request is there", () => {
    const kept = [REQUEST({ isAutomatic: true, signature: "SIGNED" }), REQUEST({ approvalId: "", signature: "SIGNED" })];
    for (const part of kept) {
      const evs = run([...OPEN, CALL, part, FINISH()]);
      const { signature: _s, ...rest } = part as { signature?: string };
      expect(frames(evs)).toMatchObject([{ kind: "tool-approval-request", frame: rest }]);
      expect(JSON.stringify(evs)).not.toContain("SIGNED");
    }
    const repeated = run([...OPEN, CALL, REQUEST({ signature: "SIGNED" }), REQUEST({ signature: "SIGNED" }), FINISH()]);
    expect(frames(repeated)).toHaveLength(1);
    expect(JSON.stringify(repeated)).not.toContain("SIGNED");
  });
});

describe("a request that is answered, repeated or malformed", () => {
  const over = (...parts: unknown[]) => run([...OPEN, CALL, ...parts]);

  it("an answer, a result, an error or a denial in the same run ends the wait", () => {
    const answers = [
      { type: "tool-approval-response", approvalId: "ap", approved: true, toolCall: CALL },
      { type: "tool-result", toolCallId: "c", toolName: "x", input: {}, output: 1 },
      { type: "tool-error", toolCallId: "c", toolName: "x", input: {}, error: new Error("e") },
      { type: "tool-output-denied", toolCallId: "c", toolName: "x" },
    ];
    for (const answer of answers) {
      const evs = over(REQUEST(), answer, FINISH("stop"));
      expect(asksOf(evs), answer.type).toHaveLength(1);
      expect(close(evs), answer.type).toMatchObject({ outcome: { type: "success" }, finishReason: "stop" });
    }
    expect(pausedAsks(over(REQUEST(), { type: "tool-result", toolCallId: "other", toolName: "x", input: {}, output: 1 }, FINISH()))).toHaveLength(1);
  });

  it("a repeated approvalId asks once; the repeat rides the raw frame", () => {
    const repeat = REQUEST({ toolCall: { ...CALL, toolCallId: "c2" } });
    const evs = over(REQUEST(), repeat, FINISH());
    expect(asksOf(evs)).toHaveLength(1);
    expect(pausedAsks(evs)).toEqual([{ askId: "ap", kind: "approval", toolCallId: "c" }]);
    expect(frames(evs).at(-1)).toMatchObject({ kind: "tool-approval-request", frame: { toolCall: { toolCallId: "c2" } } });
    const answered = over(REQUEST(), { type: "tool-approval-response", approvalId: "ap", approved: true, toolCall: CALL }, REQUEST(), FINISH("stop"));
    expect(asksOf(answered)).toHaveLength(1);
    expect(close(answered)).toMatchObject({ outcome: { type: "success" } });
  });

  it("an approvalId that is not a usable string makes no ask, and the request stays visible", () => {
    for (const approvalId of ["", 7, null, undefined, { a: 1 }, ["ap"]]) {
      const evs = over(REQUEST({ approvalId }), FINISH());
      expect(asksOf(evs)).toEqual([]);
      expect(frames(evs)).toHaveLength(1);
      expect(close(evs)).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "tool_call" });
      for (const e of evs) expect(AgEvent.safeParse(toWire(e)).success).toBe(true);
    }
  });

  it("a very long or odd id, and a request with no usable call or reason, still close validly", () => {
    for (const approvalId of ["x".repeat(1_000_000), "__proto__", "constructor", "\u0000\ud800"]) {
      const evs = over(REQUEST({ approvalId }), FINISH());
      expect(pausedAsks(evs).map((a) => a.askId)).toEqual([approvalId]);
      expect(AgEvent.safeParse(toWire(close(evs))).success).toBe(true);
      expect(fold(evs).r.needsResync).toBe(false);
    }
    for (const more of [{ toolCall: undefined }, { toolCall: "c" }, { toolCall: { toolCallId: 1 }, reason: { a: 1 } }]) {
      const evs = over(REQUEST(more), FINISH());
      // A yes to it runs something that no card shows.
      expect(pausedAsks(evs)).toEqual([{ askId: "ap", kind: "approval", message: "Not all details of this call can be shown. If you say yes, it runs with those too." }]);
    }
  });

  it("a paused close keeps the raw finish reason exactly where an unpaused one does", () => {
    const raw = (evs: AgEvent[]) => (close(evs) as { finishReasonRaw?: string }).finishReasonRaw;
    for (const finish of [{ ...FINISH("other"), rawFinishReason: "R" }, { ...FINISH("new-reason") }, { ...FINISH("length"), rawFinishReason: "R" }]) {
      const waiting = over(REQUEST(), finish);
      expect(close(waiting)).toMatchObject({ outcome: { type: "paused" } });
      expect(raw(waiting)).toBe(raw(over(finish)));
    }
    expect(raw(over(REQUEST(), { ...FINISH("other"), rawFinishReason: "R" }))).toBe("R");
    expect(raw(over(REQUEST(), { ...FINISH("tool-calls"), rawFinishReason: "R" }))).toBeUndefined();
  });

  it("a later turn of the same normalizer starts with no asks", () => {
    for (const end of [FINISH(), { type: "abort" }, { type: "__host_error__", message: "m" }]) {
      const evs = run([...OPEN, CALL, REQUEST(), end, ...OPEN, FINISH("stop")]);
      expect(close(evs), end.type).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" });
    }
    const again = run([...OPEN, CALL, REQUEST(), FINISH(), ...OPEN, REQUEST(), FINISH()]);
    expect(asksOf(again).map((a) => a.turnId)).toEqual(["turn_a_1"]); // the same request again: one question, and both turns wait for it
    expect(close(again)).toMatchObject({ outcome: { type: "paused", asks: [{}] } });
  });

  it("an error, an abort, a host error or a stream that just stops keeps its own close", () => {
    const type = (...parts: unknown[]) => close(over(REQUEST(), ...parts)).type;
    expect(type({ type: "error", error: new Error("e") }, FINISH("error"))).toBe("turn.error");
    expect(type({ type: "error", error: new Error("e") })).toBe("turn.error");
    expect(type({ type: "abort", reason: "r" })).toBe("turn.abort");
    expect(type(FINISH("interrupted"))).toBe("turn.abort");
    expect(type({ type: "__host_error__", message: "m" })).toBe("turn.error");
    expect(type()).toBe("turn.abort");
  });
});

describe("the raw frame", () => {
  it("a request that became an ask has no ext.vercel.frame", () => {
    let asked = 0;
    for (const v of VERSIONS)
      for (const [name, parts] of Object.entries(STREAMS[v]!)) {
        const evs = run(parts);
        asked += asksOf(evs).length;
        const kept = frames(evs).filter((e) => (e as { kind?: unknown }).kind === "tool-approval-request").length;
        expect(kept, `${v} ${name}`).toBe(requests(parts).length - asksOf(evs).length);
      }
    expect(asked).toBeGreaterThan(40);
  });
});
