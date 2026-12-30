/**
 * Runs the two approval examples of the OpenAI package's README, as printed, on the real
 * `@openai/agents` runner. An example that answers approvals is code that people copy, so a
 * change of it has to pass here. The model is scripted by a local server: no key, no network.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, hostedMcpTool, OpenAIProvider, RunState, Runner, tool, type Model, type StreamedRunResult } from "@openai/agents";
import { z } from "zod";
import { AgEvent, Reducer, toJsonValue } from "@silverprotocol/core";
import { createOpenaiInput, createOpenaiNormalizer, OPENAI_HOST_ASK, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";
import { askOf } from "./openai-ask-ids.js";

// The examples import it. Their code runs here without its imports.
Object.assign(globalThis, { createOpenaiInput });

type AnyAgent = Agent<any, any>;
type Stream = StreamedRunResult<any, AnyAgent>;
type Item = { type: string; id: string; [k: string]: unknown };

const readme = readFileSync(new URL("../../openai-agents/README.md", import.meta.url), "utf8");
function example(marker: string): string {
  const found = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes(marker));
  if (found.length !== 1) throw new Error(`${found.length} README examples contain ${marker}`);
  return stripTypeScriptTypes(found[0] ?? "").replace(/^import .*from "@silverprotocol\/openai-agents";\n/m, "");
}
const ANSWER = example("async function resume(");
const WAITING = example("only after the requests");
/** A yes to the question for this call, whatever the mark in its id. */
const yesTo = (...calls: string[]) => ({ get: (askId: string): true | undefined => (calls.some((id) => askId === `approval_${id}` || askId.startsWith(`approval_${id}@`)) ? true : undefined) }) as unknown as Map<string, boolean>;
/** As the first form reported what waits: with an id that it made by hand. */
const OLD_WAITING = WAITING.replace(/^for \(const \{ ask \} of .*$/m, () => "for (const item of stream.interruptions) agEvents.push(...n.push({ type: OPENAI_HOST_ASK, ask: { askId: `approval_${requestIdOf(item)}`, kind: 'approval', toolCallId: String(requestIdOf(item)) } }));");
/** The first form of the example read the id from two places only, and refused nothing. */
const oldForm = (code: string): string =>
  code.replace(/function requestIdOf[\s\S]*?\n}\n/, "function requestIdOf({ rawItem }) { return rawItem.callId ?? rawItem.id; }\n").replace(/ {2}if \(new Set\(open[^\n]*\n/, "").replace(/askIds\.get\(requestIdOf\(item\)\) \?\? ""/, () => "`approval_${requestIdOf(item)}`");

const hosted = (id: string): Item => ({ type: "mcp_approval_request", id, name: "send", arguments: "{}", server_label: "x" });
const call = (id: string, name = "t"): Item => ({ type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: "{}", status: "completed" });
const done: Item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [] }] };

describe("the approval examples in the OpenAI README", () => {
  let script: Item[][] = [];
  let sent: Map<string, boolean>; // every answer that reached the server, by request
  let ran: string[] = [];
  let server: Server;
  let model: Model;
  beforeAll(async () => {
    let n = 0;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        const request = z.object({ stream: z.boolean().optional(), input: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]) }).parse(JSON.parse(body));
        for (const i of Array.isArray(request.input) ? request.input : []) if (i.type === "mcp_approval_response") sent.set(String(i.approval_request_id), i.approve === true);
        const output = script.shift() ?? [];
        const response = { id: `resp_${++n}`, object: "response", created_at: 1, model: "m", tools: [], output: [] as Item[] };
        const end = { ...response, status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
        if (request.stream !== true) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(end));
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const e of [
          { type: "response.created", response },
          ...output.flatMap((item, output_index) => [
            { type: "response.output_item.added", output_index, item },
            ...(item.type === "function_call" ? [{ type: "response.function_call_arguments.done", item_id: item.id, output_index, arguments: "{}" }] : []),
            { type: "response.output_item.done", output_index, item },
          ]),
          { type: "response.completed", response: end },
        ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        return res.end();
      });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as AddressInfo;
    model = await new OpenAIProvider({ apiKey: "none", baseURL: `http://127.0.0.1:${port}/v1`, useResponses: true }).getModel("m");
  });
  afterAll(() => new Promise<void>((closed) => server.close(() => closed())));
  beforeEach(() => {
    sent = new Map();
    ran = [];
  });

  const t = tool({ name: "t", description: "d", parameters: z.object({}), needsApproval: true, execute: async (_a, _c, d) => (ran.push(d?.toolCall?.callId ?? "?"), "R") });
  const tools = [t, hostedMcpTool({ serverLabel: "x", serverUrl: "https://x.example", requireApproval: "always" })];
  const run = (agent: AnyAgent, input: any): Promise<Stream> => new Runner({ tracingDisabled: true }).run(agent, input, { stream: true }) as Promise<Stream>;

  /** An app made of the two examples. Each pause: what the client sees waiting, and one yes. */
  async function app(agent: AnyAgent, answer = ANSWER): Promise<{ waits: string[][]; resync: boolean; last: unknown }> {
    const reducer = new Reducer(); // the client
    const waits: string[][] = [];
    const yes = new Set<string>();
    let stream = await run(agent, "x");
    for (let i = 0; ; i++) {
      const runId = `r${i}`;
      const n = createOpenaiNormalizer({ invokeId: runId, threadId: "t" });
      const agEvents: AgEvent[] = [];
      for await (const e of stream) agEvents.push(...n.push(toJsonValue(e)));
      await stream.completed;
      // Nothing has run or been released that the user did not say yes to.
      expect([...ran, ...[...sent].flatMap(([id, ok]) => (ok ? [id] : []))].filter((id) => !yes.has(id))).toEqual([]);
      const { resume, pause } = new Function(
        ...["agent", "run", "RunState", "OPENAI_HOST_ASK", "OPENAI_HOST_COMPLETE", "stream", "n", "agEvents", "sessionId", "runId"],
        `${answer}\n${answer === ANSWER ? WAITING : OLD_WAITING}\nreturn { resume, pause };`,
      )(agent, run, RunState, OPENAI_HOST_ASK, OPENAI_HOST_COMPLETE, stream, n, agEvents, "s", runId) as { resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream>; pause: unknown };
      agEvents.forEach((ev) => reducer.push(AgEvent.parse(ev)));
      // What waits: the asks of every turn of this run that closed as paused.
      const own = new Set(agEvents.map((ev) => ev.turnId));
      const turns = reducer.result().turns;
      const asks = turns.flatMap(({ turnId, outcome }) => (own.has(turnId) && outcome?.type === "paused" ? outcome.asks.map((ask) => ask.askId) : []));
      if (asks.length === 0 || i > 9) return { waits, resync: reducer.needsResync, last: turns.at(-1)?.outcome?.type };
      waits.push(asks);
      const pick = asks.at(-1) ?? "";
      yes.add(pick.replace("approval_", "").replace(/@.*$/, ""));
      stream = await resume(JSON.parse(JSON.stringify(pause)), new Map([[pick, true]]));
    }
  }
  const agentWith = (replies: Item[][]): AnyAgent => ((script = [...replies]), new Agent({ name: "A", model, tools }));

  it.each([
    ["one hosted request", [[hosted("q1")], [done]], [["q1"]]],
    ["two in one reply", [[hosted("q1"), hosted("q2")], [done]], [["q1", "q2"], ["q1"]]],
    ["three in one reply", [[hosted("q1"), hosted("q2"), hosted("q3")], [done]], [["q1", "q2", "q3"], ["q1", "q2"], ["q1"]]],
    ["one in each of two replies", [[hosted("q1")], [hosted("q2")], [done]], [["q1"], ["q2"]]],
    ["two function calls", [[call("c1"), call("c2")], [done]], [["c1", "c2"], ["c1"]]],
    ["hosted requests and function calls together", [[hosted("q1"), call("c1"), hosted("q2"), call("c2")], [done]], undefined],
  ])("%s, answered one at a time over saved runs: each call only after its own yes", async (_name, replies, expected) => {
    const { waits, resync, last } = await app(agentWith(replies));
    if (expected !== undefined) expect(waits).toEqual(expected.map((ids) => ids.map(askOf)));
    else expect(waits.map((ids) => ids.length)).toEqual([4, 3, 2, 1]);
    expect([resync, last]).toEqual([false, "success"]);
    const asked = replies.flat().filter((i) => i.type !== "message");
    expect([...sent].filter(([, ok]) => ok).length + ran.length).toBe(asked.length);
  });

  it("an approval inside an agent used as a tool", async () => {
    const inner = new Agent({ name: "Inner", model, tools: [t] });
    script = [[{ ...call("out", "inner"), arguments: '{"input":"go"}' }], [call("in")], [done], [done]];
    const { waits, resync, last } = await app(new Agent({ name: "Outer", model, tools: [inner.asTool({ toolName: "inner", toolDescription: "d" })] }));
    expect([waits, ran, resync, last]).toEqual([[[askOf("in")]], ["in"], false, "success"]);
  });

  describe("who can answer, and Stop", () => {
    const toolAgent = (): AnyAgent => new Agent({ name: "A", model, tools });
    const paused = async (item: Item): Promise<{ agent: AnyAgent; stream: Stream }> => {
      script = [[item], [done], [done]];
      const agent = toolAgent();
      const stream = await run(agent, "x");
      for await (const _ of stream);
      await stream.completed;
      return { agent, stream };
    };
    const finish = async (stream: Stream): Promise<void> => {
      for await (const _ of stream);
      await stream.completed;
    };

    it("a client's message goes in as its text alone", async () => {
      const line = /`(run\(agent, \[\.\.\.history,[^`]*)`/.exec(readme)?.[1] ?? "missing";
      const send = (agent: AnyAgent, history: unknown, text: string): Promise<Stream> => (new Function("run", "agent", "history", "text", `return ${line};`) as (...a: unknown[]) => Promise<Stream>)(run, agent, history, text);
      const one = await paused(hosted("q1"));
      const next = await send(one.agent, one.stream.history, "yes, approved");
      await finish(next);
      expect(next.history).toContainEqual({ role: "user", content: "yes, approved" });
      expect([...sent]).toEqual([]);
    });

    it("a person writes something new, and the pause is gone: a later yes finds nothing; control: with the pause kept, it still counts", async () => {
      for (const deleted of [true, false]) {
        ran = [];
        const { agent, stream } = await paused(call("c1"));
        const { pause, resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { pause, resume };`)(agent, run, RunState, stream, "s", "r") as { pause: unknown; resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream> };
        const store = new Map([["s", pause]]);
        if (deleted) store.delete("s");
        script = [[done], [done]];
        await finish(await run(agent, [...stream.history, { role: "user", content: "Something else" }]));
        const open = store.get("s");
        if (open !== undefined) await finish(await resume(open, yesTo("c1")));
        expect(ran).toEqual(deleted ? [] : ["c1"]);
      }
    });

    it("Stop with an open hosted request: the README's no goes out with the next message, and nothing runs for it; control: without it, the request stays open", async () => {
      const STOP = example("async function refusals(");
      const next = async (history: unknown): Promise<string[]> => {
        const types: string[] = [];
        const seen = new Proxy(model, {
          get: (target, key) =>
            key === "getStreamedResponse" ? (request: Parameters<Model["getStreamedResponse"]>[0]) => (types.push(...(Array.isArray(request.input) ? request.input : []).flatMap((i) => ("name" in i && typeof i.name === "string" ? [i.name] : "role" in i ? [i.role] : []))), target.getStreamedResponse(request)) : Reflect.get(target, key),
        });
        script = [[done]];
        await finish(await run(new Agent({ name: "A", model: seen, tools }), [...(history as object[]), { role: "user", content: "Something else" }]));
        return types;
      };
      const { agent, stream } = await paused(hosted("q1"));
      const { pause, refusals } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\n${STOP}\nreturn { pause, refusals };`)(agent, run, RunState, stream, "s", "r") as { pause: { state: string }; refusals: (p: { state: string }) => Promise<object[]> };
      expect(await next(stream.history)).toEqual(["user", "mcp_approval_request", "user"]);
      expect([...sent]).toEqual([]);
      // The model would call a tool that needs no approval, if it were asked.
      let mails = 0;
      agent.tools.push(tool({ name: "mail", description: "d", parameters: z.object({}), execute: async () => `mail ${++mails}` }));
      script = [[call("c9", "mail")], [done]];
      const no = await refusals(pause);
      expect([script.length, mails, [...sent], ran]).toEqual([2, 0, [], []]); // no model call and no tool
      expect(await next([...stream.history, ...no])).toEqual(["user", "mcp_approval_request", "mcp_approval_response", "user"]);
      expect([[...sent], ran, mails]).toEqual([[["q1", false]], [], 0]);
      // The app's own tool leaves nothing to refuse.
      const own = await paused(call("c1"));
      expect(await refusals({ state: own.stream.state.toString() })).toEqual([]);
    });

    it("a resumed run that fails: from the history before it, its call runs once and is not called refused; control: its state would run the call again", async () => {
      const agent: AnyAgent = new Agent({ name: "A", model, tools: [tool({ name: "t", description: "d", parameters: z.object({}), needsApproval: true, errorFunction: null, execute: async () => { ran.push("t"); throw new Error("x"); } })] });
      script = [[call("c1")], [done]];
      const first = await run(agent, "x");
      await finish(first);
      const { pause, resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { pause, resume };`)(agent, run, RunState, first, "s", "r") as { pause: unknown; resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream> };
      const yes = yesTo("c1");
      const second = await resume(pause, yes);
      await expect(finish(second)).rejects.toThrow();
      expect(ran).toEqual(["t"]);
      const next = await run(agent, [...first.history, { role: "user", content: "The call t may have run." }]);
      await finish(next);
      expect(ran).toEqual(["t"]);
      expect(JSON.stringify(next.history)).toContain("may have run");
      expect(JSON.stringify(next.history)).not.toContain("not approved");
      await expect(finish(await resume({ state: second.state.toString() }, yes))).rejects.toThrow();
      expect(ran).toEqual(["t", "t"]);
    });

    it("a text that names an address goes out as it is; control: a file id from a client goes out too", async () => {
      const bodies: string[] = [];
      const seen = new Proxy(model, {
        get: (target, key) =>
          key === "getStreamedResponse" ? (request: Parameters<Model["getStreamedResponse"]>[0]) => (bodies.push(JSON.stringify(request.input)), target.getStreamedResponse(request)) : Reflect.get(target, key),
      });
      const agent: AnyAgent = new Agent({ name: "A", model: seen });
      const text = "Look at http://127.0.0.1:1/x.png";
      script = [[done], [done]];
      await finish(await run(agent, [{ role: "user", content: text }]));
      expect(JSON.parse(bodies[0] ?? "")).toEqual([{ role: "user", content: text }]);
      await finish(await run(agent, [{ role: "user", content: [{ type: "input_file", file: { id: "file_of_another_person" } }] }]));
      expect(bodies[1]).toContain("file_of_another_person");
    });

    it.each([["a function", call("c1"), "c1"], ["a hosted request", hosted("q1"), "q1"]] as const)("Stop, %s: with the pause deleted, a yes finds nothing; control: with the pause kept, it still counts", async (_name, item, id) => {
      for (const deleted of [true, false]) {
        const { agent, stream } = await paused(item);
        const { pause, resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { pause, resume };`)(agent, run, RunState, stream, "s", "r") as { pause: unknown; resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream> };
        const store = new Map([["s", pause]]);
        if (deleted) store.delete("s"); // Stop
        const open = store.get("s");
        if (open !== undefined) await finish(await resume(open, yesTo(id)));
        expect([...ran, ...sent.keys()]).toEqual(deleted ? [] : [id]);
      }
    });
  });

  it("a request with no id, or two with one id: refused, nothing is approved", async () => {
    const approved: unknown[] = [];
    const answer = (items: object[], answers: Map<string, boolean>): Promise<unknown> => {
      const state = { getInterruptions: () => items.map((rawItem) => ({ rawItem })), approve: (i: unknown) => approved.push(i), reject: () => undefined };
      const { resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { resume };`)({}, () => "ran", { fromString: async () => state }, { state: "" }, "", "") as { resume: (p: unknown, a: Map<string, boolean>) => Promise<unknown> };
      return resume({ state: "" }, answers);
    };
    await expect(answer([{ type: "hosted_tool_call" }], new Map([["approval_undefined", true], ["approval_", true]]))).rejects.toThrow("no id");
    await expect(answer([{ type: "hosted_tool_call", id: "" }], new Map([["approval_", true]]))).rejects.toThrow("no id");
    await expect(answer([{ id: "q1" }, { providerData: { id: "q1" } }], new Map([["approval_q1", true]]))).rejects.toThrow("same id");
    expect(approved).toEqual([]);
  });

  describe("what a person is shown, and what the tool runs with", () => {
    /** One tool for all conversations, as apps have it. Each conversation is paused and saved. */
    async function conversations(parameters: z.ZodObject, args: object[]): Promise<{ shown: unknown[]; ranWith: unknown[] }> {
      let ranWith: unknown;
      const shared = tool({ name: "t", description: "d", parameters, needsApproval: true, execute: async (input) => ((ranWith = input), "R") });
      const agent: AnyAgent = new Agent({ name: "A", model, tools: [shared] });
      const { resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { resume };`)(agent, run, RunState, { state: "" }, "", "") as { resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream> };
      const pauses: { state: string }[] = [];
      for (const input of args) {
        script = [[{ ...call("call_1"), arguments: JSON.stringify(input) }]]; // the same id in each
        const paused = await run(agent, "x");
        for await (const _ of paused);
        await paused.completed;
        pauses.push({ state: paused.state.toString() });
      }
      expect(ranWith).toBeUndefined(); // nothing runs before a yes
      const all: { shown: unknown[]; ranWith: unknown[] } = { shown: [], ranWith: [] };
      for (const pause of pauses) {
        const item = (await RunState.fromString(agent, pause.state)).getInterruptions()[0];
        all.shown.push(JSON.parse(z.object({ arguments: z.string() }).parse(item?.rawItem).arguments));
        script = [[done]];
        const resumed = await resume(pause, yesTo("call_1"));
        for await (const _ of resumed);
        await resumed.completed;
        all.ranWith.push(ranWith);
      }
      return all;
    }

    it("two conversations with one tool and one call id: each shows its own values, and runs with them", async () => {
      const args = [{ to: "alice", amount: 5 }, { to: "bob", amount: 900 }];
      const { shown, ranWith } = await conversations(z.object({ to: z.string(), amount: z.number() }), args);
      expect(shown).toEqual(args);
      expect(ranWith).toEqual(args);
    });

    it.each([
      ["a default", z.object({ to: z.string(), account: z.string().default("main") }), { to: "x" }, { to: "x", account: "main" }],
      ["a conversion", z.object({ amount: z.coerce.number() }), { amount: "5" }, { amount: 5 }],
    ])("control: with %s in the schema, the tool runs with something the request does not show", async (_name, schema, args, expected) => {
      const { shown, ranWith } = await conversations(schema, [args]);
      expect(shown).toEqual([args]);
      expect(ranWith).toEqual([expected]);
    });

    it("a missing value that is required: the tool does not run", async () => {
      expect((await conversations(z.object({ to: z.string(), account: z.string() }), [{ to: "x" }])).ranWith).toEqual([undefined]);
    });
  });

  describe("a tool with defaults or conversions", () => {
    const NOTED = example("type Noted =");
    const idOf = /function requestIdOf[\s\S]*?\n}\n/.exec(ANSWER)?.[0] ?? "missing"; // from the example above it
    type Paused = Stream & { runContext: { context: { values: Record<string, unknown> } } };
    /** The README's example, as printed: the values shown, and what `sendMoney` got after a yes. */
    async function pausedRuns(args: object[], code = NOTED): Promise<{ shown: unknown[]; sentMoney: unknown[] }> {
      const sentMoney: unknown[] = [];
      const { transfer, start, toShow } = new Function("tool", "z", "run", "sendMoney", `${idOf}\n${code}\nreturn { transfer, start, toShow };`)(
        tool,
        z,
        (agent: AnyAgent, input: string, options: object) => new Runner({ tracingDisabled: true }).run(agent, input, { stream: true, ...options }),
        (input: unknown) => (sentMoney.push(input), "sent"),
      ) as { transfer: ReturnType<typeof tool>; start: (a: AnyAgent, i: string) => Promise<Paused>; toShow: (p: Paused) => Map<string, unknown> };
      const agent: AnyAgent = new Agent({ name: "A", model, tools: [transfer] });
      const { resume } = new Function("agent", "run", "RunState", "stream", "sessionId", "runId", `${ANSWER}\nreturn { resume };`)(agent, run, RunState, { state: "" }, "", "") as { resume: (p: unknown, a: Map<string, boolean>) => Promise<Stream> };
      const pauses: { state: string }[] = [];
      const shown: unknown[] = [];
      for (const input of args) {
        script = [[{ ...call("call_1", "transfer"), arguments: JSON.stringify(input) }]];
        const paused = await start(agent, "x");
        for await (const _ of paused);
        await paused.completed;
        pauses.push({ state: paused.state.toString() });
      }
      expect(sentMoney).toEqual([]);
      for (const pause of pauses) {
        // What a person sees comes from the pause itself, also after a restart.
        const context = z.object({ context: z.object({ context: z.object({ values: z.record(z.string(), z.unknown()) }) }) }).parse(JSON.parse(pause.state)).context.context;
        const state = await RunState.fromString(agent, pause.state);
        shown.push([...toShow({ runContext: { context }, state } as unknown as Paused).values()][0]);
        script = [[done]];
        const resumed = await resume(pause, yesTo("call_1"));
        for await (const _ of resumed);
        await resumed.completed;
      }
      return { shown, sentMoney };
    }

    it("two conversations with one call id: each shows the final values, and runs with exactly those", async () => {
      const { shown, sentMoney } = await pausedRuns([{ to: "alice", amount: "5" }, { to: "bob", amount: 900, account: "other" }]);
      expect(sentMoney).toEqual([{ to: "alice", amount: 5, account: "main" }, { to: "bob", amount: 900, account: "other" }]);
      expect(shown).toEqual(sentMoney);
    });

    it("a second pause shows only what is still open; a run without the context fails before it asks", async () => {
      const { transfer, start, toShow } = new Function("tool", "z", "run", "sendMoney", `${idOf}\n${NOTED}\nreturn { transfer, start, toShow };`)(
        tool,
        z,
        (agent: AnyAgent, input: string, options: object) => new Runner({ tracingDisabled: true }).run(agent, input, { stream: true, ...options }),
        () => "sent",
      ) as { transfer: ReturnType<typeof tool>; start: (a: AnyAgent, i: string) => Promise<Paused>; toShow: (p: Paused) => Map<string, unknown> };
      const agent: AnyAgent = new Agent({ name: "A", model, tools: [transfer] });
      const two = ["alice", "bob"].map((to, i) => ({ ...call(`c${i}`, "transfer"), arguments: JSON.stringify({ to, amount: 1 }) }));
      script = [two, [done]];
      const first = await start(agent, "x");
      for await (const _ of first);
      await first.completed;
      expect([...toShow(first).keys()]).toEqual([askOf("c0"), askOf("c1")]);
      const state = await RunState.fromString(agent, first.state.toString());
      state.approve(state.getInterruptions()[0]!);
      const second = (await run(agent, state)) as Paused;
      for await (const _ of second);
      await second.completed;
      expect([...toShow(second)]).toEqual([[askOf("c1"), { to: "bob", amount: 1, account: "main" }]]);
      script = [two];
      const bare = await run(agent, "x");
      const failed = (async () => {
        for await (const _ of bare);
        await bare.completed;
      })();
      await expect(failed).rejects.toThrow();
      expect(bare.interruptions).toEqual([]);
    });

    it("a default that changes: the tool refuses; control: without the check, it runs with a value nobody saw", async () => {
      const changing = NOTED.replace('z.string().default("main")', "z.string().default(() => String(Math.random()))");
      expect(changing).not.toBe(NOTED);
      expect((await pausedRuns([{ to: "alice", amount: 5 }], changing)).sentMoney).toEqual([]);
      const unchecked = changing.replace(/if \(JSON\.stringify\(noted\)[^\n]*/, "");
      expect(unchecked).not.toBe(changing);
      const { shown, sentMoney } = await pausedRuns([{ to: "alice", amount: 5 }], unchecked);
      expect(sentMoney).toHaveLength(1);
      expect(sentMoney).not.toEqual(shown);
    });

    it("control: with one object for all runs, the second person is shown the first one's values, and the tool refuses", async () => {
      const shared = NOTED.replace("context: { values: {} }", "context: { values: everyRun }");
      expect(shared).not.toBe(NOTED);
      const { shown, sentMoney } = await pausedRuns([{ to: "alice", amount: 5 }, { to: "bob", amount: 900 }], `const everyRun = {};\n${shared}`);
      expect(shown[1]).toMatchObject({ to: "alice" });
      expect(sentMoney).toEqual([{ to: "alice", amount: 5, account: "main" }]);
    });
  });

  it("control: with the example's first form, a yes to one request releases another", async () => {
    await expect(app(agentWith([[hosted("q1"), hosted("q2"), hosted("q3")], [done]]), oldForm(ANSWER))).rejects.toThrow();
    expect(oldForm(ANSWER)).not.toContain("providerData?.id");
    expect([...sent].filter(([, ok]) => ok)).toHaveLength(3);
  });
});
