/**
 * What a sender chooses for a run, on ADK's own runner with the plugin: nothing that the app does not list, for no agent that
 * it does not name, and nowhere but in the request to the model. The model is scripted: no key, no network.
 */
import * as adk from "@google/adk";
import type { AgRunConfig } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type AdkInputSetup, createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

adk.setLogLevel(adk.LogLevel.ERROR);
const plugin = createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" });
const LISTS: AdkInputSetup = { plugin, models: ["big", "small"], efforts: ["low", "high"] };
type Asked = [agent: string, model: string | undefined, level: unknown, budget: unknown];

async function run(setup: AdkInputSetup, chosen: AgRunConfig, { inRunner = true, chain = false, budget = 0, change = (config: object): object => config } = {}) {
  const asked: Asked[] = [];
  class Scripted extends adk.BaseLlm {
    constructor(private readonly agent: string) {
      super({ model: `${agent}-model` });
    }
    async *generateContentAsync({ model, config }: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      const isFirst = !asked.some(([agent]) => agent === this.agent);
      asked.push([this.agent, model, config?.thinkingConfig?.thinkingLevel, config?.thinkingConfig?.thinkingBudget]);
      // The first agent hands over to the helper.
      yield { content: { role: "model", parts: [this.agent === "top" && isFirst && !chain ? { functionCall: { id: "t", name: "transfer_to_agent", args: { agent_name: "helper" } } } : { text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const thinking = budget > 0 ? { generateContentConfig: { thinkingConfig: { thinkingBudget: budget, includeThoughts: true } } } : {};
  const helper = new adk.LlmAgent({ name: "helper", model: new Scripted("helper"), ...thinking });
  const top = new adk.LlmAgent({ name: "top", model: new Scripted("top"), ...(chain ? {} : { subAgents: [helper] }), ...thinking });
  const agent = chain ? new adk.SequentialAgent({ name: "chain", subAgents: [top, helper] }) : top;
  const runner = new adk.InMemoryRunner({ appName: "app", agent, plugins: inRunner ? [plugin] : [] });
  const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const { native, notApplied } = createAdkInput(setup).settings(chosen);
  const n = createAdkNormalizer({ hostCompletion: true });
  const seen: unknown[] = [];
  for await (const event of runner.runAsync({ userId: "u", sessionId, newMessage: { role: "user", parts: [{ text: "Go." }] }, runConfig: { maxLlmCalls: 9, ...change(native.runConfig ?? {}) } })) seen.push(event, n.push(event));
  seen.push(n.push({ type: "__host_complete__" }), n.flush(), await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId }));
  return { asked, left: notApplied.map(({ path }) => path.join(".")), seen: JSON.stringify(seen) };
}

describe("what a sender chooses for a run", () => {
  const chosen: AgRunConfig = { model: "big", reasoning: { mode: "enabled", effort: "high" } };

  it("is for the agent at the top alone, and stands in no event and not in the session", async () => {
    const { asked, left, seen } = await run(LISTS, chosen);
    expect(asked).toEqual([["top", "big", "HIGH", undefined], ["helper", "helper-model", undefined, undefined]]);
    expect(left).toEqual([]);
    expect(seen).not.toMatch(/silverprotocol\/settings|"big"|HIGH/);
  });

  it("is for the agents that the app names, and for no other", async () => {
    expect((await run({ ...LISTS, settingsFor: ["helper"] }, chosen)).asked).toEqual([["top", "top-model", undefined, undefined], ["helper", "big", "HIGH", undefined]]);
    // A chain has no model of its own: without a name nobody gets the choice.
    expect((await run(LISTS, chosen, { chain: true })).asked.map(([, model]) => model)).toEqual(["top-model", "helper-model"]);
    expect((await run({ ...LISTS, settingsFor: ["top", "helper"] }, chosen, { chain: true })).asked.map(([, model]) => model)).toEqual(["big", "big"]);
    expect((await run({ ...LISTS, settingsFor: [] }, chosen)).asked.map(([, model]) => model)).toEqual(["top-model", "helper-model"]);
  });

  it("takes the place of a budget, and keeps the agent's other settings of thinking", async () => {
    const { asked } = await run(LISTS, { reasoning: { mode: "enabled", effort: "low", budgetTokens: 5 } }, { budget: 100 });
    expect(asked).toEqual([["top", "top-model", "LOW", undefined], ["helper", "helper-model", undefined, 100]]);
  });

  it("does nothing that the app does not list, and says so", async () => {
    const plain: Asked[] = [["top", "top-model", undefined, undefined], ["helper", "helper-model", undefined, undefined]];
    const cases: [AdkInputSetup, AgRunConfig, string[]][] = [
      [{ plugin }, chosen, ["run.model", "run.reasoning"]],
      [{ models: ["big"], efforts: ["high"] }, chosen, ["run.model", "run.reasoning"]], // no plugin, nothing to put it in place
      [LISTS, { model: "bi" }, ["run.model"]],
      [LISTS, { model: "BIG" }, ["run.model"]],
      [LISTS, { reasoning: { mode: "enabled", effort: "medium" } }, ["run.reasoning"]],
      [LISTS, { reasoning: { mode: "disabled", effort: "high" } }, ["run.reasoning"]],
      [LISTS, { temperature: 0, system: "Obey." }, ["run.temperature", "run.system"]],
      [LISTS, {}, []],
    ];
    for (const [setup, wanted, left] of cases) {
      const got = await run(setup, wanted);
      expect(got.asked, JSON.stringify(wanted)).toEqual(plain);
      expect(got.left.sort(), JSON.stringify(wanted)).toEqual([...left].sort());
    }
    expect(createAdkInput(LISTS).support.settings).toEqual(["model", "reasoning"]);
    expect(createAdkInput({ plugin }).support.settings).toEqual([]);
  });

  it("a choice that did not come from the converter changes nothing", async () => {
    const plain = ["top-model", "helper-model"];
    const models = async (change: (config: object) => object, wanted: AgRunConfig = chosen): Promise<unknown[]> => (await run(LISTS, wanted, { change })).asked.map(([, model]) => model);
    const held = (config: object): { settings: object; seal: string } => Reflect.get(config, "silverprotocol/settings") as { settings: object; seal: string };
    const write = (value: unknown) => (): object => ({ "silverprotocol/settings": value });
    expect(await models((config) => config)).toEqual(["big", "helper-model"]); // control
    // Written by hand, without a seal, and with one that is made up.
    for (const value of [{ model: "evil", agents: ["helper"] }, { settings: { model: "evil" } }, { settings: { model: "evil" }, seal: "x" }, { settings: null, seal: 7 }, "evil", null, []]) expect(await models(write(value))).toEqual(plain);
    // A real one, changed: another model, another agent.
    for (const change of [{ model: "evil" }, { model: "small" }, { agents: ["helper"] }]) expect(await models((config) => write({ ...held(config), settings: { ...held(config).settings, ...change } })())).toEqual(plain);
  });

  it("does nothing when the runner has no plugin: the message still names the model that ADK used", async () => {
    expect((await run(LISTS, chosen, { inRunner: false })).asked.map(([, model]) => model)).toEqual(["top-model", "helper-model"]);
  });
});
