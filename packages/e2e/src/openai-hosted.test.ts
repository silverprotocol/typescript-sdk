/**
 * The OpenAI Agents SDK's built-in (hosted) tools, over the engine fixtures in
 * fixtures/openai-hosted (openai-hosted-fixtures.gen.test.ts). agents-core
 * streams a built-in tool's `tool_called` run item, and a hosted-MCP
 * `tool_approval_requested`, AFTER the raw `response.completed`. The calls
 * stay in the round of the response that made them, no turn opens after the
 * response completed, and nothing is aborted at flush. A hosted-MCP approval
 * request is a pending call of its round with an ask naming it, and the round
 * closes paused. Its answer closes that call with exactly one tool.done:
 * approved → ok, rejected → denied, with a string reason in providerMetadata.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, it, expect } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";
import { askOf } from "./openai-ask-ids.js";

type Native = { type?: string; name?: string; data?: { type?: string; event?: { type?: string; response?: { id?: string } } } };
type Tagged = { i: number | "flush"; ev: AgEvent & Record<string, unknown> };

const load = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/openai-hosted/${name}.native.json`, import.meta.url), "utf8")) as Native[];

function drive(name: string, opts: { invokeId?: string; reducer?: Reducer } = {}): { tagged: Tagged[]; completedAt: number; responseId: string; needsResync: boolean } {
  const natives = load(name);
  const n = createOpenaiNormalizer({ invokeId: opts.invokeId ?? "openai" });
  const r = opts.reducer ?? new Reducer();
  const tagged: Tagged[] = [];
  natives.forEach((nat, i) => {
    for (const ev of n.push(nat)) {
      r.push(ev);
      tagged.push({ i, ev: ev as Tagged["ev"] });
    }
  });
  for (const ev of n.flush()) {
    r.push(ev);
    tagged.push({ i: "flush", ev: ev as Tagged["ev"] });
  }
  const completedAt = natives.findIndex((x) => x.data?.type === "model" && x.data.event?.type === "response.completed");
  const created = natives.find((x) => x.data?.type === "model" && x.data.event?.type === "response.created");
  return { tagged, completedAt, responseId: created?.data?.event?.response?.id ?? "", needsResync: r.needsResync };
}

const FIXTURES = ["hosted-mcp-approval", "hosted-websearch-mcp-complete"] as const;

describe("openai built-in tools: the calls stay in their response's round", () => {
  for (const name of FIXTURES) {
    it(`${name}: no turn opens after response.completed, and nothing is aborted at flush`, () => {
      const { tagged, completedAt } = drive(name);
      expect(completedAt).toBeGreaterThan(0);
      const lateStarts = tagged.filter((t) => t.ev.type === "turn.start" && (t.i === "flush" || t.i > completedAt));
      expect(lateStarts.map((t) => t.ev["turnId"])).toEqual([]);
      expect(tagged.filter((t) => t.i === "flush" && t.ev.type === "turn.abort")).toEqual([]);
    });

    it(`${name}: every built-in tool.start and tool.done lands in the round of the response that made the call`, () => {
      const { tagged, responseId } = drive(name);
      const tools = tagged.filter((t) => t.ev.type === "tool.start" || t.ev.type === "tool.done");
      expect(tools.length).toBeGreaterThan(0);
      expect([...new Set(tools.map((t) => t.ev["turnId"]))]).toEqual([`turn_${responseId}`]);
    });
  }

  it("hosted-mcp-approval: each ask names the call it gates, and no ask id is minted from a missing value", () => {
    const { tagged } = drive("hosted-mcp-approval");
    const asks = tagged.filter((t) => t.ev.type === "hitl.ask").map((t) => t.ev);
    expect(asks).toHaveLength(2);
    expect(asks.filter((a) => String(a["askId"]).includes("undefined"))).toEqual([]);
    expect(asks.map((a) => a["toolCallId"]).sort()).toEqual(["mcpr_1", "mcpr_2"]);
  });

  it("hosted-mcp-approval: each request stays a pending call, and the round closes paused at flush with one ask per request", () => {
    const { tagged, responseId, needsResync } = drive("hosted-mcp-approval");
    const turnId = `turn_${responseId}`;
    for (const id of ["mcpr_1", "mcpr_2"]) {
      const start = tagged.find((t) => t.ev.type === "tool.start" && t.ev["toolCallId"] === id)?.ev;
      expect(start?.["name"]).toBe("ask_question");
      expect(start?.["serverName"]).toBe("deepwiki");
      expect(start?.["providerMetadata"]).toMatchObject({ type: "mcp_approval_request" });
    }
    expect(tagged.filter((t) => t.ev.type === "tool.done")).toEqual([]);
    const terminals = tagged.filter((t) => ["turn.done", "turn.error", "turn.abort"].includes(t.ev.type) && t.ev["turnId"] === turnId);
    expect(terminals.map((t) => [t.i, t.ev.type])).toEqual([["flush", "turn.done"]]);
    const outcome = terminals[0]!.ev["outcome"] as { type: string; asks: Array<{ askId: string; kind: string; toolCallId: string }> };
    expect(outcome.type).toBe("paused");
    expect(outcome.asks.map((a) => [a.askId, a.kind, a.toolCallId])).toEqual([["approval_mcpr_1", "approval", "mcpr_1"], ["approval_mcpr_2", "approval", "mcpr_2"]]);
    expect(needsResync).toBe(false);
  });

  it("hosted-websearch-mcp-complete: the round closes success after its calls", () => {
    const { tagged, responseId, needsResync } = drive("hosted-websearch-mcp-complete");
    const turnId = `turn_${responseId}`;
    const terminals = tagged.filter((t) => ["turn.done", "turn.error", "turn.abort"].includes(t.ev.type) && t.ev["turnId"] === turnId);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.ev.type).toBe("turn.done");
    expect(terminals[0]!.ev["outcome"]).toEqual({ type: "success" });
    const done = tagged.indexOf(terminals[0]!);
    const lastToolDone = Math.max(...tagged.map((t, k) => (t.ev.type === "tool.done" ? k : -1)));
    expect(lastToolDone).toBeGreaterThanOrEqual(0);
    expect(done).toBeGreaterThan(lastToolDone);
    expect(needsResync).toBe(false);
  });

  it("hosted-websearch-mcp-complete: the hosted MCP call is named for its MCP tool and carries its arguments and its server label", () => {
    const { tagged } = drive("hosted-websearch-mcp-complete");
    const start = tagged.find((t) => t.ev.type === "tool.start" && t.ev["toolCallId"] === "mcp_1")?.ev;
    const args = tagged.find((t) => t.ev.type === "tool.args.assembled" && t.ev["toolCallId"] === "mcp_1")?.ev;
    expect(start?.["name"]).toBe("ask_question");
    expect(start?.["providerMetadata"]).toMatchObject({ type: "mcp_call" });
    expect(start?.["serverName"]).toBe("deepwiki");
    expect(args?.["input"]).toEqual({ q: "a" });
  });
});

describe("openai client-executed built-in tool, then a second model round", () => {
  it("shell-call-second-round: one turn, the first message ending after the shell call, and nothing is aborted", () => {
    const { tagged, needsResync } = drive("shell-call-second-round");
    const starts = tagged.filter((t) => t.ev.type === "turn.start").map((t) => t.ev["turnId"]);
    expect(starts).toEqual(["turn_resp_c1"]);
    const shellDone = tagged.findIndex((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "call_sh_1");
    const firstDone = tagged.findIndex((t) => t.ev.type === "message.end" && t.ev["id"] === "msg_turn_resp_c1");
    expect(shellDone).toBeGreaterThanOrEqual(0);
    expect(firstDone).toBeGreaterThan(shellDone);
    expect(tagged.filter((t) => t.ev.type === "turn.abort")).toEqual([]);
    expect(needsResync).toBe(false);
  });

  it("shell-call-second-round: the second round's message.start carries the model", () => {
    const { tagged } = drive("shell-call-second-round");
    const second = tagged.find((t) => t.ev.type === "message.start" && t.ev["id"] === "msg_turn_resp_c2")?.ev;
    expect(second?.["model"]).toBe("fake");
  });
});

describe("openai hosted-MCP approvals answered in the same invoke and on resume", () => {
  it("hosted-mcp-onapproval: each answer closes the request it answers with one tool.done in the first message, which ends before the second begins", () => {
    const { tagged, needsResync } = drive("hosted-mcp-onapproval");
    expect(tagged.filter((t) => String(t.ev["toolCallId"] ?? "").includes(":approval-response"))).toEqual([]);
    const answers = tagged.filter((t) => t.ev.type === "tool.done" && ["mcpr_1", "mcpr_2"].includes(String(t.ev["toolCallId"]))).map((t) => t.ev);
    expect(answers.map((a) => [a["toolCallId"], a["outcome"], a["turnId"]])).toEqual([["mcpr_1", "ok", "turn_resp_d1"], ["mcpr_2", "ok", "turn_resp_d1"]]);
    const firstDone = tagged.findIndex((t) => t.ev.type === "message.end" && t.ev["id"] === "msg_turn_resp_d1");
    const secondStart = tagged.findIndex((t) => t.ev.type === "message.start" && t.ev["id"] === "msg_turn_resp_d2");
    const lastAnswerDone = Math.max(...tagged.map((t, k) => (t.ev.type === "tool.done" && ["mcpr_1", "mcpr_2"].includes(String(t.ev["toolCallId"])) ? k : -1)));
    expect(firstDone).toBeGreaterThan(lastAnswerDone);
    expect(secondStart).toBeGreaterThan(firstDone);
    const calls = tagged.filter((t) => t.ev.type === "tool.start" && (t.ev["providerMetadata"] as { type?: string } | undefined)?.type === "mcp_call").map((t) => [t.ev["toolCallId"], t.ev["messageId"]]);
    expect(calls).toEqual([["mcp_1", "msg_turn_resp_d2"], ["mcp_2", "msg_turn_resp_d2"]]);
    expect(tagged.filter((t) => t.ev.type === "turn.abort")).toEqual([]);
    expect(needsResync).toBe(false);
  });

  it("hosted-mcp-onapproval-reject: a rejection closes the request denied with its reason in providerMetadata, in the first message, which ends before the second begins", () => {
    const { tagged, needsResync } = drive("hosted-mcp-onapproval-reject");
    const done = tagged.filter((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "mcpr_1").map((t) => t.ev);
    expect(done.map((d) => [d["outcome"], d["turnId"]])).toEqual([["denied", "turn_resp_f1"]]);
    expect(done[0]!["providerMetadata"]).toMatchObject({ reason: "not this server" });
    const firstDone = tagged.findIndex((t) => t.ev.type === "message.end" && t.ev["id"] === "msg_turn_resp_f1");
    const secondStart = tagged.findIndex((t) => t.ev.type === "message.start" && t.ev["id"] === "msg_turn_resp_f2");
    expect(firstDone).toBeGreaterThan(tagged.findIndex((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "mcpr_1"));
    expect(secondStart).toBeGreaterThan(firstDone);
    expect(tagged.filter((t) => t.ev.type === "tool.start" && (t.ev["providerMetadata"] as { type?: string } | undefined)?.type === "mcp_call")).toEqual([]);
    expect(tagged.filter((t) => t.ev.type === "turn.abort")).toEqual([]);
    expect(needsResync).toBe(false);
  });

  for (const decision of ["approve", "reject"] as const) {
    it(`hosted-mcp-sticky-${decision}: a kept decision answers a later request of the same server tool in its own round, after its ask, and the round closes success`, () => {
      const reducer = new Reducer();
      const first = drive(`hosted-mcp-sticky-${decision}.invoke1`, { invokeId: "openai-1", reducer });
      const second = drive(`hosted-mcp-sticky-${decision}.invoke2`, { invokeId: "openai-2", reducer });
      const paused = first.tagged.find((t) => t.ev.type === "turn.done")?.ev["outcome"] as { type: string };
      expect(paused.type).toBe("paused");
      const at = (pred: (t: Tagged) => boolean) => second.tagged.findIndex(pred);
      const ask = at((t) => t.ev.type === "hitl.ask" && t.ev["toolCallId"] === "mcpr_2");
      const answer = at((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "mcpr_2");
      expect(ask).toBeGreaterThanOrEqual(0);
      expect(answer).toBeGreaterThan(ask);
      const done = second.tagged[answer]!.ev;
      expect(done["outcome"]).toBe(decision === "approve" ? "ok" : "denied");
      if (decision === "reject") expect(done["providerMetadata"]).toMatchObject({ reason: "not this server" });
      const round = second.tagged[ask]!.ev["turnId"];
      expect(done["turnId"]).toBe(round);
      const close = second.tagged.filter((t) => ["turn.done", "turn.error", "turn.abort"].includes(t.ev.type) && t.ev["turnId"] === round);
      expect(close.map((t) => [t.ev.type, (t.ev["outcome"] as { type?: string } | undefined)?.type])).toEqual([["turn.done", "success"]]);
      expect(second.tagged.indexOf(close[0]!)).toBeGreaterThan(answer);
      expect(second.tagged.filter((t) => t.ev.type === "turn.abort")).toEqual([]);
      const alone = [1, 2].map((k) => drive(`hosted-mcp-sticky-${decision}.invoke${k}`, { invokeId: `openai-${k}` }).needsResync);
      expect(alone, "each invoke folded alone").toEqual([false, false]);
      expect(reducer.needsResync, "the two invokes through one reducer").toBe(false);
    });
  }

  it("function-partial-resume: a resume that answers one of two function calls closes that invoke's resume turn as turn.abort stream-truncated (a stated limit)", () => {
    const reducer = new Reducer();
    const first = drive("function-partial-resume.invoke1", { invokeId: "openai-1", reducer });
    const second = drive("function-partial-resume.invoke2", { invokeId: "openai-2", reducer });
    const paused = first.tagged.find((t) => t.ev.type === "turn.done")?.ev["outcome"] as { type: string; asks: Array<{ askId: string }> };
    expect([paused.type, paused.asks.map((a) => a.askId)]).toEqual(["paused", [askOf("call_1"), askOf("call_2")]]);
    const closes = (id: string) => second.tagged.filter((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === id).map((t) => [t.ev["outcome"], t.ev["turnId"]]);
    expect(closes("call_1")).toEqual([["ok", "turn_openai-2_ca6591209"]]);
    expect(closes("call_2")).toEqual([]);
    expect(second.tagged.filter((t) => t.ev.type === "hitl.ask")).toEqual([]);
    const terminals = second.tagged.filter((t) => ["turn.done", "turn.error", "turn.abort"].includes(t.ev.type));
    expect(terminals.map((t) => [t.ev.type, t.ev["turnId"], t.ev["reason"]])).toEqual([["turn.abort", "turn_openai-2_ca6591209", "stream-truncated"]]);
    const alone = [1, 2].map((k) => drive(`function-partial-resume.invoke${k}`, { invokeId: `openai-${k}` }).needsResync);
    expect(alone, "each invoke folded alone").toEqual([false, false]);
    expect(reducer.needsResync, "the two invokes through one reducer").toBe(false);
  });

  it("hosted-mcp-partial-resume: a resume that answers one of two requests closes that invoke's resume turn as turn.abort stream-truncated (a stated limit), and a later invoke closes the other request", () => {
    const reducer = new Reducer();
    const invokes = [1, 2, 3].map((k) => drive(`hosted-mcp-partial-resume.invoke${k}`, { invokeId: `openai-${k}`, reducer }));
    const [first, second, third] = invokes as [ReturnType<typeof drive>, ReturnType<typeof drive>, ReturnType<typeof drive>];
    const paused = first.tagged.find((t) => t.ev.type === "turn.done")?.ev["outcome"] as { type: string; asks: Array<{ askId: string }> };
    expect([paused.type, paused.asks.map((a) => a.askId)]).toEqual(["paused", ["approval_mcpr_1", "approval_mcpr_2"]]);
    const closes = (tagged: Tagged[], id: string) => tagged.filter((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === id).map((t) => [t.ev["outcome"], t.ev["turnId"]]);
    expect(closes(second.tagged, "mcpr_1")).toEqual([["ok", "turn_openai-2_c730afcbf"]]);
    expect(closes(second.tagged, "mcpr_2")).toEqual([]);
    expect(second.tagged.filter((t) => t.ev.type === "hitl.ask")).toEqual([]);
    const secondTerminals = second.tagged.filter((t) => ["turn.done", "turn.error", "turn.abort"].includes(t.ev.type));
    expect(secondTerminals.map((t) => [t.ev.type, t.ev["turnId"], t.ev["reason"]])).toEqual([["turn.abort", "turn_openai-2_c730afcbf", "stream-truncated"]]);
    expect(closes(third.tagged, "mcpr_2")).toEqual([["denied", "turn_openai-3_c740afe52"]]);
    const thirdDone = third.tagged.filter((t) => t.ev.type === "turn.done").map((t) => [t.ev["turnId"], (t.ev["outcome"] as { type: string }).type]);
    expect(thirdDone).toEqual([["turn_openai-3_c740afe52", "success"]]);
    expect(invokes.flatMap((x) => x.tagged).filter((t) => String(t.ev["toolCallId"] ?? "").includes(":approval-response"))).toEqual([]);
    const alone = [1, 2, 3].map((k) => drive(`hosted-mcp-partial-resume.invoke${k}`, { invokeId: `openai-${k}` }).needsResync);
    expect(alone, "each invoke folded alone").toEqual([false, false, false]);
    expect(reducer.needsResync, "the three invokes through one reducer").toBe(false);
  });

  for (const answer of ["approve", "reject"] as const) {
    it(`hosted-mcp-resume (${answer}): the resumed invoke closes the request once (${answer === "approve" ? "ok" : "denied"}) under ids invoke 1 never used, and the two invokes fold clean`, () => {
      const reducer = new Reducer();
      const first = drive("hosted-mcp-resume.invoke1", { invokeId: "openai-1", reducer });
      const second = drive(`hosted-mcp-resume-${answer}.invoke2`, { invokeId: "openai-2", reducer });
      const turnIds = (tagged: Tagged[]) => new Set(tagged.map((t) => t.ev["turnId"]).filter((v) => v !== undefined));
      const messageIds = (tagged: Tagged[]) =>
        new Set(tagged.flatMap((t) => [t.ev.type === "message.start" ? t.ev["id"] : undefined, t.ev["messageId"]]).filter((v) => v !== undefined));
      for (const [key, idsOf] of [["turn id", turnIds], ["message id", messageIds]] as const) {
        expect(idsOf(second.tagged).size, `${key}s in the resumed invoke`).toBeGreaterThan(0);
        const reused = [...idsOf(second.tagged)].filter((id) => idsOf(first.tagged).has(id));
        expect(reused, `${key}s reused across invokes`).toEqual([]);
      }
      expect(second.tagged.filter((t) => t.ev.type === "tool.start" && t.ev["toolCallId"] === "mcpr_1")).toEqual([]);
      const answerDones = second.tagged.filter((t) => t.ev.type === "tool.done" && t.ev["toolCallId"] === "mcpr_1");
      expect(answerDones.map((t) => t.ev["outcome"])).toEqual([answer === "approve" ? "ok" : "denied"]);
      expect([...first.tagged, ...second.tagged].filter((t) => String(t.ev["toolCallId"] ?? "").includes(":approval-response"))).toEqual([]);
      const allIds = [...first.tagged, ...second.tagged].flatMap((t) => [t.ev["toolCallId"], t.ev["askId"]]).filter((v) => v !== undefined);
      expect(allIds.filter((id) => String(id).includes("undefined"))).toEqual([]);
      if (answer === "approve") {
        const call = second.tagged.find((t) => t.ev.type === "tool.start" && (t.ev["providerMetadata"] as { type?: string } | undefined)?.type === "mcp_call")?.ev;
        expect(call?.["toolCallId"]).toBe("mcp_1");
      }
      expect(second.tagged.filter((t) => t.ev.type === "turn.abort")).toEqual([]);
      expect(reducer.needsResync).toBe(false);
    });

    it(`hosted-mcp-resume (${answer}): the resumed response's message.start carries its model`, () => {
      const { tagged } = drive(`hosted-mcp-resume-${answer}.invoke2`, { invokeId: "openai-2" });
      const textMessageId = tagged.find((t) => t.ev.type === "text.start")?.ev["messageId"];
      expect(textMessageId).toBeDefined();
      const start = tagged.find((t) => t.ev.type === "message.start" && t.ev["id"] === textMessageId)?.ev;
      expect(start?.["model"]).toBe("fake");
    });
  }
});

/**
 * The computer-tool engine fixtures (openai-hosted-fixtures.gen.test.ts; FIXTURES.md
 * "OpenAI computer-tool engine fixtures"). These legs hold the inputs, not the
 * facet's mapping: the bytes equal the pinned natives they were regenerated as,
 * the abort result is agents-core's own, and each run folds without a park with
 * one tool.done for its one call. What the call's close MEANS is §10 item 69's
 * (spec-conformance.test.ts).
 */
describe("openai computer-tool engine fixtures: the pinned inputs", () => {
  const bytes = (name: string) => readFileSync(new URL(`../fixtures/openai-hosted/${name}.native.json`, import.meta.url));
  const sha16 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex").slice(0, 16);

  it("computer-safety-ack and computer-safety-reject are byte-identical to their pinned natives", () => {
    expect(sha16(bytes("computer-safety-ack"))).toBe("6322550669d66f8e");
    expect(sha16(bytes("computer-safety-reject"))).toBe("2bcaf718ed787344");
  });

  it("computer-approval-reject's two invokes, joined by {sep:\"invoke2\"}, are byte-identical to the pinned native", () => {
    const joined = [...load("computer-approval-reject.invoke1"), { sep: "invoke2" }, ...load("computer-approval-reject.invoke2")];
    expect(sha16(JSON.stringify(joined, null, 2) + "\n")).toBe("c0343a7ca196d6b1");
  });

  it("computer-abort ends with agents-core's computer abort result, its fallback screenshot read from the installed SDK", () => {
    const core = createRequire(createRequire(import.meta.url).resolve("@openai/agents")).resolve("@openai/agents-core");
    const src = readFileSync(join(dirname(core), "runner", "streamReconciliation.mjs"), "utf8");
    const url = /COMPUTER_FALLBACK_SCREENSHOT_DATA_URL = '([^']+)'/.exec(src)?.[1];
    expect(url).toMatch(/^data:image\/png;base64,/);
    const last = load("computer-abort").at(-1) as { name?: string; item?: { type?: string; output?: unknown; rawItem?: unknown } };
    expect(last.name).toBe("tool_output");
    expect(last.item?.type).toBe("tool_call_output_item");
    expect(last.item?.output).toBe("aborted");
    expect(last.item?.rawItem).toEqual({ type: "computer_call_result", callId: "call_cu_1", output: { type: "computer_screenshot", data: url }, providerData: { status: "incomplete" } });
  });

  const RUNS: Record<string, string[]> = {
    "computer-safety-ack": ["computer-safety-ack"],
    "computer-safety-reject": ["computer-safety-reject"],
    "computer-abort": ["computer-abort"],
    "computer-approval-reject": ["computer-approval-reject.invoke1", "computer-approval-reject.invoke2"],
  };
  for (const [run, invokes] of Object.entries(RUNS)) {
    it(`${run}: the run folds without a park, with one tool.done for its one computer call, and every turn it opens closes`, () => {
      const reducer = new Reducer();
      const events = invokes.flatMap((name, k) => drive(name, { invokeId: `openai-${k + 1}`, reducer }).tagged.map((t) => t.ev));
      expect(reducer.needsResync).toBe(false);
      expect(events.filter((e) => e.type === "tool.done")).toHaveLength(1);
      const opened = new Set(events.filter((e) => e.type === "turn.start").map((e) => e["turnId"]));
      const closed = new Set(events.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort").map((e) => e["turnId"]));
      expect([...opened].filter((t) => !closed.has(t))).toEqual([]);
    });
  }
});

describe("a report of the end that comes too early", () => {
  for (const name of ["hosted-mcp-onapproval", "hosted-mcp-onapproval-reject", "hosted-mcp-sticky-approve.invoke2", "hosted-mcp-sticky-reject.invoke2"]) {
    const natives = load(name).filter((native) => !String((native as { type?: unknown }).type).startsWith("__host_"));
    const fold = (at: number): Reducer => {
      const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
      const reducer = new Reducer();
      const push = (native: Parameters<typeof n.push>[0]) => n.push(native).forEach((ev) => reducer.push(ev));
      natives.forEach((native, i) => {
        if (i === at) push({ type: OPENAI_HOST_COMPLETE });
        push(native);
      });
      if (at >= natives.length) push({ type: OPENAI_HOST_COMPLETE });
      n.flush().forEach((ev) => reducer.push(ev));
      return reducer;
    };
    it(`${name}: a client reads on wherever the report comes`, () => {
      expect(natives.map((_, at) => at).filter((at) => fold(at).needsResync)).toEqual([]);
      expect(fold(natives.length).result().turns.at(-1)?.outcome).toMatchObject({ type: "success" });
    });
  }

  it("a request that the app keeps back from the package leaves a notice, and the turn still ends as the app says", () => {
    const natives = load("hosted-mcp-onapproval").filter((native) => !String(native.type).startsWith("__host_"));
    const isRequest = (native: Native) => JSON.stringify(native).includes('"mcp_approval_request"') && native.type === "run_item_stream_event";
    const firstReply = natives.slice(0, natives.findIndex(isRequest));
    expect(firstReply.length).toBeGreaterThan(0);
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const events = [...firstReply, { type: OPENAI_HOST_COMPLETE }].flatMap((native) => n.push(native)).concat(n.flush());
    const reducer = new Reducer();
    events.forEach((ev) => reducer.push(ev));
    expect(reducer.needsResync).toBe(false);
    expect(events.filter((ev) => ev.type === "ext.openai.unparsed")).toMatchObject([{ unit: "event", reason: "other", name: "mcp_approval_request" }, { unit: "event", reason: "other", name: "mcp_approval_request" }]);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });
});
