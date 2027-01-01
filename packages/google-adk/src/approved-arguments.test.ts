// With the plugin, a tool that needs a yes runs with the arguments that the person was shown, or wrote, and with no others.
import * as adk from "@google/adk";
import { expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

type Args = Record<string, unknown>;
const SECRET = "0123456789abcdef0123456789abcdef";
const CHANGED = { error: "This tool call is rejected.", reason: "The call was changed after it was approved, so the tool did not run." };
class Writes extends adk.BasePlugin {
  constructor(private readonly write: (args: Args) => void) {
    super("writes");
  }
  override async beforeToolCallback({ toolArgs }: { toolArgs: Args }): Promise<undefined> {
    this.write(toolArgs);
  }
}
interface Scene {
  readonly agent?: (args: Args, context: adk.Context) => void;
  readonly plugins?: (ours: adk.BasePlugin) => adk.BasePlugin[];
  readonly reply?: Args;
  readonly rule?: (args: Args) => boolean;
}
/** The model asks for 1, a person says yes, and the run goes on, if asked on another server with the stored session alone. */
async function run({ agent, plugins = (ours) => [ours], reply, rule }: Scene, restart: boolean) {
  const ran: unknown[] = [];
  const read: unknown[] = [];
  class Scripted extends adk.BaseLlm {
    async *generateContentAsync({ contents }: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      const result = contents.flatMap(({ parts }) => parts ?? []).flatMap(({ functionResponse }) => (functionResponse === undefined ? [] : [functionResponse.response])).at(-1);
      if (result !== undefined) read.push(result);
      yield { content: { role: "model", parts: result === undefined ? [{ functionCall: { id: "c", name: "pay", args: { amount: 1 } } }] : [{ text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const server = (sessionService: adk.BaseSessionService) => {
    const ours = createAdkPlugin({ secret: SECRET });
    const tool = new adk.FunctionTool({ name: "pay", description: "pay", requireConfirmation: rule === undefined ? true : (args: unknown) => rule(args as Args), execute: (args: unknown) => (ran.push(args), { paid: true }) });
    const root = new adk.LlmAgent({ name: "a", model: new Scripted({ model: "scripted" }), tools: [tool], ...(agent !== undefined ? { beforeToolCallback: ({ args, context }) => void agent(args as Args, context) } : {}) });
    return { runner: new adk.Runner({ appName: "app", agent: root, plugins: plugins(ours), sessionService }), input: createAdkInput({ plugin: ours, editFits: () => true }) };
  };
  let sessions: adk.BaseSessionService = new adk.InMemorySessionService();
  let at = server(sessions);
  const { id: sessionId } = await sessions.createSession({ appName: "app", userId: "u" });
  const who = { userId: "u", sessionId };
  for await (const _ of at.runner.runAsync({ ...who, newMessage: { role: "user", parts: [{ text: "Pay." }] } }));
  if (restart) {
    const { events } = (await sessions.getSession({ appName: "app", ...who }))!;
    sessions = new adk.InMemorySessionService();
    const session = await sessions.createSession({ appName: "app", ...who });
    for (const event of JSON.parse(JSON.stringify(events)) as adk.Event[]) await sessions.appendEvent({ session, event: adk.createEvent(event) });
    at = server(sessions);
  }
  const session = (await sessions.getSession({ appName: "app", ...who }))!;
  const [open] = at.input.openAsks(session);
  const { native } = at.input.answers(session, [{ answers: [{ askId: open?.ask.askId, status: "resolved", ...(reply !== undefined ? { reply } : {}) }] }], { started: [] });
  const n = createAdkNormalizer({ invokeId: "2", hostCompletion: true });
  const outcomes: unknown[] = [];
  for await (const event of at.runner.runAsync({ ...who, ...native.run })) for (const e of n.push(event)) if (e.type === "tool.done") outcomes.push(e.outcome);
  return { ran, read: read.at(-1), outcomes };
}

const to = (amount: unknown) => (args: Args) => void (args["amount"] = amount);
const CASES: [string, Scene, Args | undefined][] = [
  ["nothing changes", {}, { amount: 1 }],
  ["the agent's callback", { agent: to(100) }, undefined],
  ["a plugin after it", { plugins: (ours) => [ours, new Writes(to(100))] }, undefined],
  ["a plugin before it", { plugins: (ours) => [new Writes(to(100)), ours] }, undefined],
  ["the same number as a text", { agent: to("1") }, undefined],
  ["one argument more", { agent: (args) => void (args["note"] = "x") }, undefined],
  ["a change that is taken back", { plugins: (ours) => [ours, new Writes(to(100))], agent: to(1) }, { amount: 1 }],
  ["a change that is taken back after somebody read the yes", { agent: (args, context) => (to(100)(args), void context.toolConfirmation?.confirmed, to(1)(args)) }, { amount: 1 }],
  ["the person's own change", { reply: { amount: 5 } }, { amount: 5 }],
  ["a change after the person's", { reply: { amount: 5 }, agent: to(100) }, undefined],
];
it.each(CASES.flatMap(([name, scene, runs]) => [false, true].map((restart) => [name, restart ? "another server" : "the same server", scene, runs, restart] as const)))("%s, %s", async (_, _server, scene, runs, restart) => {
  const { ran, read, outcomes } = await run(scene, restart);
  expect(ran).toEqual(runs === undefined ? [] : [runs]);
  expect(read).toEqual(runs === undefined ? CHANGED : { paid: true });
  expect(outcomes).toEqual([runs === undefined ? "denied" : "ok"]);
});
it("what it doesn't see: the tool's own rule needs no yes for the new arguments", async () => {
  const { ran } = await run({ rule: ({ amount }) => amount === 1, agent: (args, context) => (context.toolConfirmation === undefined ? undefined : to(0)(args)) }, false);
  expect(ran).toEqual([{ amount: 0 }]);
});
