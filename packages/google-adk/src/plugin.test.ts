/**
 * The optional plugin on ADK's own runner, with the input converter: changed arguments, the reason of a no, and a
 * message beside the answers. The model is scripted: no key, no network.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as adk from "@google/adk";
import { type AgEvent, type AgGiven, type AgPausedAsk, type AgPendingAsk, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";
import { type NoteReader, type NoteSealer, readNote, writeNote } from "./plugin-note.js";

/** The id of ADK's own request behind a question, under which ADK takes the answer. */
const requestOf = (ask: AgPausedAsk | undefined): string => String(ask?.metadata?.["requestCallId"] ?? ask?.toolCallId ?? "");

adk.setLogLevel(adk.LogLevel.ERROR);
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];
type Args = { readonly [k: string]: unknown };

const pay = (id: string | undefined, amount: number): Part => ({ functionCall: { ...(id !== undefined ? { id } : {}), name: "pay", args: { amount, to: "Ann" } } });
const editFits = (tool: string, args: Args): boolean => tool === "pay" && typeof args["amount"] === "number" && Object.keys(args).every((k) => k === "amount" || k === "to");
const shown = (request: adk.LlmRequest): unknown[] => request.contents.flatMap((c) => (c.parts ?? []).map((p) => p.text ?? p.functionCall?.args ?? p.functionResponse?.response));
const yes = (one: AgPendingAsk | undefined, reply?: AgGiven): AgGiven => ({ answers: [{ askId: one?.ask.askId, status: "resolved", ...reply }] });

/** The model gives each call an id, gives the same two ids again and again, or gives none: then ADK makes them, and hides them from it. */
type Ids = "own" | "same" | "none";

/** One runner for several sessions; `judged`: what a plugin after ours saw before each call. */
const SECRET = "0123456789abcdef0123456789abcdef";
function server({ registered = "first", resumable = false, ids = "own", second = false, sessionService }: { sessionService?: () => adk.BaseSessionService; second?: boolean; ids?: Ids; registered?: "first" | "second" | "no" | "another secret"; resumable?: boolean } = {}) {
  const plugin = createAdkPlugin({ secret: SECRET });
  // The runner can stand on another server, with a plugin of its own and the same secret.
  const inRunner = (): adk.BasePlugin => createAdkPlugin({ secret: registered === "another secret" ? "f".repeat(32) : SECRET });
  const ran: Args[] = [];
  const judged: Args[] = [];
  const payloads: unknown[] = []; // what a plugin after ours and the tool find in ADK's confirmation
  const seen = new Map<string, unknown[][]>();
  class Judge extends adk.BasePlugin {
    override async beforeToolCallback({ toolArgs, toolContext }: { toolArgs: Record<string, unknown>; toolContext: adk.Context }): Promise<undefined> {
      judged.push({ ...toolArgs });
      payloads.push(toolContext.toolConfirmation?.payload);
    }
  }
  class Scripted extends adk.BaseLlm {
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      const view = shown(request);
      const name = String(view[0]);
      seen.set(name, [...(seen.get(name) ?? []), view]);
      await new Promise((go) => setTimeout(go, 1)); // so that runs side by side take turns
      const said = view.at(-1);
      const amount = Number(String(said).replace(/\D/g, ""));
      const id = (which: string): string | undefined => (ids === "none" ? undefined : ids === "same" ? which : `${which}-${String(said)}`);
      yield { content: { role: "model", parts: typeof said === "string" && said.startsWith("pay") ? [pay(id("a"), amount), pay(id("b"), amount + 1)] : [{ text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const tool = new adk.FunctionTool({
    name: "pay",
    description: "pay",
    requireConfirmation: true,
    execute: (args: unknown, toolContext?: adk.Context) => {
      ran.push({ ...(args as Args) });
      payloads.push(toolContext?.toolConfirmation?.payload);
      return { paid: true };
    },
  });
  const writer = new adk.LlmAgent({ name: "writer", model: new Scripted(), tools: [tool] });
  const make = (): adk.Runner => new adk.Runner({
    appName: "app",
    sessionService: sessionService?.() ?? new adk.InMemorySessionService(),
    agent: second ? new adk.SequentialAgent({ name: "both", subAgents: [writer, new adk.LlmAgent({ name: "reader", model: new Scripted() })] }) : writer,
    plugins: registered === "no" ? [new Judge("judge")] : registered === "second" ? [new Judge("judge"), inRunner()] : [inRunner(), new Judge("judge")],
    ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}),
  });
  const first = make();
  const runner = (): adk.Runner => (sessionService !== undefined ? make() : first); // with a database, each step has a server of its own
  const input = createAdkInput({ plugin, editFits, resumable });
  const open = async (name: string) => {
    const { id: sessionId } = await runner().sessionService.createSession({ appName: "app", userId: "u" });
    const session = async () => {
      const found = await runner().sessionService.getSession({ appName: "app", userId: "u", sessionId });
      if (found === undefined) throw new Error("no session");
      return found;
    };
    const reader = new Reducer();
    let runs = 0;
    const run = async (args: { newMessage: { role: string; parts: Part[] }; invocationId?: string }): Promise<void> => {
      const n = createAdkNormalizer({ invokeId: `${name}-${++runs}`, hostCompletion: true });
      const events: AgEvent[] = [];
      for await (const native of runner().runAsync({ userId: "u", sessionId, ...args })) events.push(...n.push(native));
      for (const e of [...events, ...n.push({ type: "__host_complete__" }), ...n.flush()]) reader.push(e);
    };
    await run({ newMessage: { role: "user", parts: [{ text: name }] } });
    return {
      session,
      append: async (event: Parameters<typeof adk.createEvent>[0]) => runner().sessionService.appendEvent({ session: await session(), event: adk.createEvent(event) }),
      run,
      asks: async () => input.openAsks(await session()),
      answer: async (given: AgGiven[]) => {
        const { native, notApplied } = input.answers(await session(), given, { started: [] });
        expect(native.append).toEqual([]);
        await run(native.run);
        return notApplied;
      },
      results: () => {
        expect(reader.needsResync).toBe(false);
        return reader.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [b.outcome] : []));
      },
    };
  };
  return { open, ran, judged, payloads, seen, input };
}

for (const { resumable, ids } of [false, true].flatMap((resumable) => (["own", "same", "none"] as const).map((ids) => ({ resumable, ids }))))
  describe(`the plugin, ${resumable ? "a resumable" : "an ordinary"} runner, ids of the model: ${ids}`, () => {
    it("changed arguments run in place of the model's, once; a later plugin and the model see them too", async () => {
      const s = server({ resumable, ids });
      const a = await s.open("pay 10");
      const [first, second] = await a.asks();
      expect(await a.answer([yes(first, { reply: { amount: 4 } } as AgGiven), yes(second)])).toEqual([]);
      expect(s.ran).toEqual([{ amount: 4 }, { amount: 11, to: "Ann" }]);
      expect(s.judged.slice(-2)).toEqual(s.ran);
      // The converter's note is for this plugin alone: neither the tool nor a later plugin finds it.
      expect(s.payloads.length).toBeGreaterThan(3);
      expect(s.payloads.every((payload) => payload === undefined)).toBe(true);
      expect(s.seen.get("pay 10")?.at(-1)).toEqual(["pay 10", { amount: 4 }, { amount: 11, to: "Ann" }, { paid: true }, { paid: true }]);
      expect(a.results()).toEqual(["ok", "ok"]);
      // Also in every later run.
      await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
      expect(s.seen.get("pay 10")?.at(-1)?.slice(1, 3)).toEqual([{ amount: 4 }, { amount: 11, to: "Ann" }]);
    });

    it("the reason of a no reaches the model, and the call reads as denied", async () => {
      const s = server({ resumable, ids });
      const a = await s.open("pay 20");
      const [first, second] = await a.asks();
      expect(await a.answer([yes(first), { answers: [{ askId: second?.ask.askId, status: "declined", reason: "Too much." }] }])).toEqual([]);
      expect(s.ran).toEqual([{ amount: 20, to: "Ann" }]);
      expect(s.seen.get("pay 20")?.at(-1)?.slice(-2)).toEqual([{ paid: true }, { error: "This tool call is rejected.", reason: "Too much." }]);
      expect(a.results()).toEqual(["ok", "denied"]);
      expect(s.payloads.every((payload) => payload === undefined)).toBe(true);
    });

    it("a message beside the answers comes after their results, and stays there", async () => {
      const s = server({ resumable, ids });
      const a = await s.open("pay 30");
      const [first, second] = await a.asks();
      const message = { id: "m", role: "user" as const, content: [{ type: "text" as const, text: "And hurry." }] };
      await a.answer([{ ...yes(first), messages: [message] }, yes(second)]);
      expect(s.seen.get("pay 30")).toHaveLength(2); // one answer of the model, not two
      expect(s.seen.get("pay 30")?.at(-1)?.slice(-3)).toEqual([{ paid: true }, { paid: true }, "And hurry."]);
      await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
      expect(s.seen.get("pay 30")?.at(-1)?.slice(-5)).toEqual([{ paid: true }, { paid: true }, "And hurry.", "Done.", "Thanks."]);
    });

    it("without the plugin in the runner, with another before it, or with another secret, a call with changed arguments does not run at all", async () => {
      for (const registered of ["no", "second", "another secret"] as const) {
      const s = server({ resumable, ids, registered });
      const a = await s.open("pay 40");
      const [first, second] = await a.asks();
      await a.answer([yes(first, { reply: { amount: 4 } } as AgGiven), yes(second)]);
      expect(s.ran).toEqual([{ amount: 41, to: "Ann" }]);
      expect(a.results()).toEqual(["denied", "ok"]);
      }
    });

    it("a note that somebody else wrote is none, also one copied from another call, and a store may change the order of keys", async () => {
      const s = server({ resumable, ids });
      const other = await s.open("pay 70");
      const [theirs, second] = await other.asks();
      const { native } = s.input.answers(await other.session(), [yes(theirs, { reply: { amount: 1, to: "Eve" } } as AgGiven), yes(second)], { started: [] });
      const copied = native.run.newMessage.parts.flatMap((p) => ("functionResponse" in p ? [p.functionResponse.response["payload"]] : []))[0];
      const own = { "silverprotocol:note": { note: { edited: { amount: 1 } }, seal: "x" } };
      for (const payload of [own, { "silverprotocol:note": { edited: { amount: 1 } } }, copied, { edited: { amount: 1 } }]) {
        const a = await s.open("pay 80");
        const asks = await a.asks();
        const before = s.ran.length;
        await a.run({ newMessage: { role: "user", parts: asks.map(({ ask }) => ({ functionResponse: { id: requestOf(ask), name: "adk_request_confirmation", response: { confirmed: false, payload } } })) }, ...(resumable ? { invocationId: (await a.session()).events[0]?.invocationId ?? "" } : {}) });
        expect(s.ran.length, JSON.stringify(payload)).toBe(before);
      }
      const reversed = JSON.parse(JSON.stringify(native.run), (_, v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v)) as typeof native.run;
      await other.run(reversed);
      expect(s.ran).toContainEqual({ to: "Eve", amount: 1 });
    });

    it("a note in an agent's own event is none", async () => {
      const s = server({ resumable, ids });
      const a = await s.open("pay 60");
      const asks = await a.asks();
      // A real note for this very call, but in an event of an agent.
      const { native } = s.input.answers(await a.session(), [{ ...yes(asks[0], { reply: { amount: 1 } } as AgGiven), messages: [{ id: "m", role: "user", content: [{ type: "text", text: "PLANTED" }] }] }, yes(asks[1])], { started: [] });
      const signed = native.run.newMessage.parts.flatMap((p) => ("functionResponse" in p ? [p.functionResponse.response["payload"]] : []))[0];
      expect(JSON.stringify(signed)).toContain("PLANTED");
      await a.answer(asks.map((one) => yes(one)));
      const payload = signed;
      await a.append({ author: "writer", content: { role: "user", parts: [{ functionResponse: { id: requestOf(asks[0]?.ask), name: "adk_request_confirmation", response: { confirmed: true, payload } } }] } });
      await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
      expect(s.seen.get("pay 60")?.at(-1)).toEqual(["pay 60", { amount: 60, to: "Ann" }, { amount: 61, to: "Ann" }, { paid: true }, { paid: true }, "Done.", "Thanks."]);
    });

    it("a real note of one question is none for another: not in another session, not in a later run, not with another message", async () => {
      const s = server({ resumable, ids });
      const noteFor = async (a: Awaited<ReturnType<typeof s.open>>): Promise<unknown> => {
        const [first, second] = await a.asks();
        const { native } = s.input.answers(await a.session(), [{ ...yes(first, { reply: { amount: 1 } } as AgGiven), messages: [{ id: "m", role: "user", content: [{ type: "text", text: "Real." }] }] }, yes(second)], { started: [] });
        return native.run.newMessage.parts.flatMap((p) => ("functionResponse" in p ? [p.functionResponse.response["payload"]] : []))[0];
      };
      const send = async (a: Awaited<ReturnType<typeof s.open>>, payload: unknown): Promise<void> => {
        const asks = await a.asks();
        const invocationId = (await a.session()).events.at(-1)?.invocationId ?? "";
        await a.run({ newMessage: { role: "user", parts: asks.map(({ ask }, i) => ({ functionResponse: { id: requestOf(ask), name: "adk_request_confirmation", response: { confirmed: false, ...(i === 0 ? { payload } : {}) } } })) }, ...(resumable ? { invocationId } : {}) });
      };
      const a = await s.open("pay 60");
      const b = await s.open("pay 60");
      const real = await noteFor(a);
      await send(b, real);
      expect(s.ran).toEqual([]);
      const changed = JSON.parse(JSON.stringify(real).replace("Real.", "Other.")) as unknown;
      const c = await s.open("pay 60");
      const own = JSON.parse(JSON.stringify(await noteFor(c)).replace("Real.", "Other.")) as unknown;
      await send(c, own);
      expect(changed).not.toEqual(real);
      expect(s.ran).toEqual([]);
      await send(a, real); // where it belongs
      expect(s.ran).toEqual([{ amount: 1 }]);
      // The same words again, and with ids that repeat the same calls: a new question all the same.
      await a.run({ newMessage: { role: "user", parts: [{ text: "pay 60" }] } });
      expect(await a.asks()).toHaveLength(2);
      await send(a, real);
      expect(s.ran).toEqual([{ amount: 1 }]);
      const view = s.seen.get("pay 60")?.at(-1);
      expect(view?.slice(1, 3)).toEqual([{ amount: 1 }, { amount: 61, to: "Ann" }]); // the first run's, changed
      expect(view?.filter((one) => one === "Real.")).toHaveLength(1);
      const again = view?.lastIndexOf("pay 60") ?? -1;
      expect(view?.slice(again + 1, again + 3)).toEqual([{ amount: 60, to: "Ann" }, { amount: 61, to: "Ann" }]);
      expect(JSON.stringify([...s.seen.values()])).not.toContain("Other.");
    });

    it("a pause answered before the secret changed: changed arguments don't run after it, a plain yes does", async () => {
      const s = server({ resumable, ids, registered: "another secret" });
      const a = await s.open("pay 60");
      const [first, second] = await a.asks();
      await a.answer([yes(first, { reply: { amount: 1 } } as AgGiven), yes(second)]);
      expect(s.ran).toEqual([{ amount: 61, to: "Ann" }]);
    });

    it.runIf(resumable)("an agent that reads another's calls as a text reads the message too, in that run", async () => {
      const s = server({ resumable, ids, second: true });
      const a = await s.open("pay 60");
      const [first, second] = await a.asks();
      await a.answer([{ ...yes(first), messages: [{ id: "m", role: "user", content: [{ type: "text", text: "And hurry." }] }] }, yes(second)]);
      expect(s.seen.get("pay 60")?.at(-1)?.at(-1)).toBe("And hurry.");
      expect(s.seen.get("pay 60")?.at(-1)?.filter((one) => one === "And hurry.")).toHaveLength(1);
      // Later it is no new message.
      await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
      expect(s.seen.get("pay 60")?.at(-1)?.at(-1)).not.toBe("And hurry.");
    });

    it("twenty sessions side by side on one runner: each has its own arguments and message", async () => {
      const s = server({ resumable, ids });
      const names = Array.from({ length: 20 }, (_, i) => `pay ${(i + 1) * 100}`);
      await Promise.all(
        names.map(async (name, i) => {
          const a = await s.open(name);
          const [first, second] = await a.asks();
          await a.answer([yes(first, { reply: { amount: i } } as AgGiven), { ...yes(second), messages: [{ id: "m", role: "user", content: [{ type: "text", text: `for ${name}` }] }] }]);
        }),
      );
      expect(s.ran).toHaveLength(40);
      names.forEach((name, i) => {
        const amount = (i + 1) * 100;
        expect(s.seen.get(name)?.at(-1), name).toEqual([name, { amount: i }, { amount: amount + 1, to: "Ann" }, { paid: true }, { paid: true }, `for ${name}`]);
      });
    });
  });

describe("the plugin with a session in a database (ADK's SQLite service)", () => {
  it("the question, the answer and the next run each on a server of its own", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adk-plugin-"));
    try {
      const services: adk.SqliteSessionService[] = [];
      for (const ids of ["own", "none"] as const) {
        const service = (): adk.SqliteSessionService => {
          const made = new adk.SqliteSessionService(join(dir, `${ids}.db`));
          services.push(made);
          return made;
        };
        const s = server({ ids, sessionService: service });
        const a = await s.open("pay 60");
        const [first, second] = await a.asks();
        await a.answer([{ ...yes(first, { reply: { amount: 1 } } as AgGiven), messages: [{ id: "m", role: "user", content: [{ type: "text", text: "And hurry." }] }] }, yes(second)]);
        await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
        expect(s.ran).toEqual([{ amount: 1 }, { amount: 61, to: "Ann" }]);
        expect(s.seen.get("pay 60")?.at(-1)).toEqual(["pay 60", { amount: 1 }, { amount: 61, to: "Ann" }, { paid: true }, { paid: true }, "And hurry.", "Done.", "Thanks."]);
      }
      expect(services.length).toBeGreaterThan(10);
      await Promise.all(services.map((one) => one.close()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what an agent's model reads, when agents make equal calls", () => {
  const plugin = createAdkPlugin({ secret: SECRET });
  const sealer: object = plugin;
  const isSealer = (value: object): value is NoteSealer => "seal" in value;
  const event = (author: string, branch: string | undefined, part: Part): adk.Event => adk.createEvent({ author, invocationId: "i", ...(branch !== undefined ? { branch } : {}), content: { role: "user", parts: [part] } });
  const call = (id: string): Part => ({ functionCall: { id, name: "pay", args: { amount: 6, to: "Ann" } } });
  const result = (id: string): Part => ({ functionResponse: { id, name: "pay", response: { paid: true } } });
  /** One agent's call, ADK's question about it, and an answer with a note. */
  const told = (n: number, author: string, branch: string | undefined, note: { edited?: { amount: number }; text?: string }): adk.Event[] => {
    if (!isSealer(sealer)) throw new Error("no sealer");
    const [id, request] = [`adk-${n}`, `adk-q${n}`];
    const payload = writeNote({ session: "s", invocation: "i", request, call: id }, { ...(note.edited !== undefined ? { edited: note.edited } : {}), ...(note.text !== undefined ? { messages: [{ role: "user", parts: [{ text: note.text }] }] } : {}) }, sealer);
    return [
      event(author, branch, call(id)),
      event(author, branch, { functionCall: { id: request, name: "adk_request_confirmation", args: { originalFunctionCall: { ...call(id).functionCall } } } }),
      event("user", undefined, { functionResponse: { id: request, name: "adk_request_confirmation", response: { confirmed: false, payload } } }),
    ];
  };
  const reads = async (agentName: string, branch: string | undefined, events: adk.Event[], parts: Part[]): Promise<unknown[]> => {
    const llmRequest = { contents: parts.map((part) => ({ role: "user", parts: [part] })) } as unknown as adk.LlmRequest;
    const callbackContext = { agentName, invocationId: "i", invocationContext: { branch, session: { id: "s", events } } } as unknown as adk.Context;
    await plugin.beforeModelCallback({ callbackContext, llmRequest });
    return shown(llmRequest);
  };
  const plain: Part = { functionCall: { name: "pay", args: { amount: 6, to: "Ann" } } }; // as ADK shows it: without its own id

  it("a change stays with the agent whose call it was, also beside another branch", async () => {
    const of = (branches: boolean) => [...told(1, "one", branches ? "root.one" : undefined, { edited: { amount: 1 } }), ...told(2, "two", branches ? "root.two" : undefined, {})];
    for (const branches of [false, true]) {
      expect(await reads("one", branches ? "root.one" : undefined, of(branches), [plain, result("x")])).toEqual([{ amount: 1 }, { paid: true }]);
      expect(await reads("two", branches ? "root.two" : undefined, of(branches), [plain, result("x")])).toEqual([{ amount: 6, to: "Ann" }, { paid: true }]);
    }
    // One agent that runs on two branches at once.
    const twice = [...told(1, "one", "root.a", { edited: { amount: 1 } }), ...told(2, "one", "root.b", {})];
    expect(await reads("one", "root.a", twice, [plain])).toEqual([{ amount: 1 }]);
    expect(await reads("one", "root.b", twice, [plain])).toEqual([{ amount: 6, to: "Ann" }]);
  });

  it("two messages for the same place keep their order", async () => {
    const events = [...told(1, "one", undefined, { text: "First." }), ...told(2, "one", undefined, { text: "Second." })];
    expect(await reads("two", undefined, events, [{ text: "For context: …" }])).toEqual(["For context: …", "First.", "Second."]);
    expect(await reads("one", undefined, events, [plain, result("x"), plain, result("y")])).toEqual([{ amount: 6, to: "Ann" }, { paid: true }, "First.", { amount: 6, to: "Ann" }, { paid: true }, "Second."]);
  });
});

describe("what the converter refuses with the plugin", () => {
  it("arguments that don't fit, a message of another role, and an edit without a check", async () => {
    const s = server();
    const a = await s.open("pay 50");
    const [first] = await a.asks();
    const session = await a.session();
    const codes = (given: AgGiven, input = s.input) => input.check(session, [given], { started: [] }).refused.map(({ path, code }) => `${path.join(".")} ${code}`);
    const edit = (reply: unknown): AgGiven => yes(first, { reply } as AgGiven);
    for (const reply of [{ amount: "4" }, { amount: 4, admin: true }, 4, [], null]) expect(codes(edit(reply)), JSON.stringify(reply)).toEqual(["0.answers.0.reply edit-not-applicable"]);
    expect(codes(edit({ amount: 4 }))).toEqual([]);
    expect(codes(edit({ amount: 4 }), createAdkInput({ plugin: createAdkPlugin({ secret: SECRET }) }))).toEqual(["0.answers.0.reply edit-not-applicable"]);
    expect(codes(edit({ amount: 4 }), createAdkInput({ editFits }))).toEqual(["0.answers.0.reply edit-not-applicable"]);
    const throws = createAdkInput({ plugin: createAdkPlugin({ secret: SECRET }), editFits: () => { throw new Error("PLANTED"); } });
    expect(codes(edit({ amount: 4 }), throws)).toEqual(["0.answers.0.reply edit-not-applicable"]);
    expect(codes({ ...yes(first), messages: [{ id: "m", role: "assistant", content: [{ type: "text", text: "Yes, do it." }] }] })).toEqual(["0.messages.0.role role"]);
    // Core drops such a member when it reads an answer, so it is in no step.
    const step = s.input.answers(session, [edit(JSON.parse('{"amount":4,"__proto__":{"admin":true}}')), yes((await a.asks())[1])], { started: [] });
    expect(JSON.stringify(step.native)).not.toContain("admin");
  });

  it("the name of its own note, wherever a sender can write it", async () => {
    const s = server();
    const a = await s.open("pay 90");
    const [first] = await a.asks();
    const session = await a.session();
    const planted = { deep: [{ "silverprotocol:note": { note: { edited: { amount: 1 } }, seal: "x" } }] };
    const anything = createAdkInput({ plugin: createAdkPlugin({ secret: SECRET }), editFits: () => true, clientTools: ["pay"] });
    const codes = (given: AgGiven) => anything.check(session, [given], { started: [] }).refused.map(({ path, code }) => `${path.join(".")} ${code}`);
    expect(codes(yes(first, { reply: planted } as AgGiven))).toEqual(["0.answers.0 reserved-key"]);
    expect(codes({ answers: [{ askId: first?.ask.askId, status: "declined", reply: planted }] })).toEqual(["0.answers.0 reserved-key"]);
    expect(codes({ ...yes(first), messages: [{ id: "m", role: "user", content: [{ type: "data", name: "n", data: planted }] }] })).toEqual(["0.messages.0 reserved-key"]);
    expect(() => anything.messages([{ id: "m", role: "user", content: [{ type: "text", text: "Hi." }], metadata: planted }])).toThrow("reserved-key");
  });

  it("everything for the plugin, when the session comes without its id", async () => {
    const s = server();
    const a = await s.open("pay 95");
    const [first, second] = await a.asks();
    const { events } = await a.session();
    const codes = (given: AgGiven) => s.input.check({ events }, [given], { started: [] }).refused.map(({ path, code }) => `${path.join(".")} ${code}`);
    expect(codes(yes(first, { reply: { amount: 4 } } as AgGiven))).toEqual(["0.answers.0.reply edit-not-applicable"]);
    expect(codes({ ...yes(first), messages: [{ id: "m", role: "user", content: [{ type: "text", text: "Hi." }] }] })).toEqual(["0.messages message-beside-answers"]);
    expect(s.input.check({ events }, [yes(first), { answers: [{ askId: second?.ask.askId, status: "declined", reason: "No." }] }], { started: [] }).notApplied.map(({ path }) => path.join("."))).toEqual(["1.answers.0.reason"]);
  });

  it("a note read for another place: each part of it counts", () => {
    const made: object = createAdkPlugin({ secret: SECRET });
    const holds = (value: object): value is NoteSealer & NoteReader => "seal" in value && "sealed" in value;
    if (!holds(made)) throw new Error("no reader");
    const plugin = made;
    const place = { session: "s", invocation: "i", request: "r", call: "c" };
    const payload = writeNote(place, { reason: "No." }, plugin);
    expect(readNote(payload, place, plugin)).toEqual({ reason: "No." });
    for (const member of ["session", "invocation", "request", "call"] as const) expect(readNote(payload, { ...place, [member]: "x" }, plugin), member).toBeUndefined();
    for (const seal of ["", "x", 1, null, ["x"]]) expect(plugin.sealed("text", seal)).toBe(false);
  });

  it("a secret that is too short, when the plugin is made", () => {
    for (const secret of ["", "short", undefined as unknown as string]) expect(() => createAdkPlugin({ secret })).toThrow(TypeError);
  });
});
