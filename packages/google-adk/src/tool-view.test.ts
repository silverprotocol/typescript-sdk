/** The app's word on which view belongs to which tool: the option `toolView`. */
import { type AgEvent, Reducer, TOOL_VIEW_KEY } from "@silverprotocol/core";
import { describe, expect, it, vi } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";

const VIEW = { resourceUri: "ui://weather/card" };
const event = (parts: object[], more: object = {}): object => ({ id: "e", invocationId: "i", author: "writer", content: { role: "model", parts }, ...more });
const call = event([{ functionCall: { id: "c1", name: "get_weather", args: { city: "Bern" } } }]);
const result = event([{ functionResponse: { id: "c1", name: "get_weather", response: { sun: true } } }]);
const views = (events: AgEvent[]) => events.flatMap((e) => (e.type === "tool.start" || e.type === "tool.done" ? [[e.type, typeof e.toolMetadata === "object" && e.toolMetadata !== null ? Reflect.get(e.toolMetadata, TOOL_VIEW_KEY) : undefined]] : []));

describe("toolView", () => {
  it("is asked once for a call, by the tool's name, and stands on its start and its result", () => {
    const toolView = vi.fn((name: string) => (name === "get_weather" ? VIEW : undefined));
    const n = createAdkNormalizer({ toolView });
    const events = [call, result].flatMap((e) => n.push(e));
    expect(views(events)).toEqual([["tool.start", VIEW], ["tool.done", VIEW]]);
    expect(toolView.mock.calls).toEqual([["get_weather", undefined]]);
  });

  it("a result in a later run than its call has the view too, also one that the input converter reports", () => {
    const toolView = () => VIEW;
    expect(views(createAdkNormalizer({ toolView }).push(result))).toEqual([["tool.done", VIEW]]);
    const n = createAdkNormalizer({ toolView });
    expect(n.push({ author: "writer", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "get_weather", response: { sun: true } } }] } })).toEqual([]);
    expect(views(n.push(event([{ text: "Sunny." }])))).toEqual([["tool.done", VIEW]]);
    const alone = createAdkNormalizer({ toolView });
    alone.push({ author: "writer", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "get_weather", response: { sun: true } } }] } });
    expect(views(alone.flush())).toEqual([["tool.done", VIEW]]);
  });

  it("of two results with one id, the card has the view of the one that it shows", () => {
    const toolView = (name: string) => (name === "plain" ? undefined : { resourceUri: `ui://${name}` });
    const two = (...names: (string | undefined)[]) => event(names.map((name) => ({ functionResponse: { id: "c1", ...(name !== undefined ? { name } : {}), response: { from: name ?? "nobody" } } })));
    for (const [first, second, view] of [["card", "pay", "ui://card"], ["pay", "plain", "ui://pay"], ["plain", "pay", undefined], [undefined, "pay", undefined]] as const) {
      const done = createAdkNormalizer({ toolView }).push(two(first, second)).filter((e) => e.type === "tool.done");
      expect(JSON.stringify(done[0])).toContain(JSON.stringify({ from: first ?? "nobody" }));
      expect(views(done.slice(0, 1))).toEqual([["tool.done", view === undefined ? undefined : { resourceUri: view }]]);
    }
  });

  it("the report of an answered approval goes the whole way with it", () => {
    const input = createAdkInput();
    const asked = { originalFunctionCall: { id: "c1", name: "get_weather", args: { city: "Bern" } }, toolConfirmation: { hint: "", confirmed: false } };
    const session = { id: "s", events: [call, event([{ functionCall: { id: "a1", name: "adk_request_confirmation", args: asked } }], { longRunningToolIds: ["a1"] })] };
    const [open] = input.openAsks(session);
    const { report } = input.answers(session, [], { started: [open?.key ?? ""] });
    const n = createAdkNormalizer({ toolView: () => VIEW });
    expect(views([...report.flatMap((r) => n.push(r)), ...n.flush()])).toEqual([["tool.done", VIEW]]);
  });

  it("the data of a result whose view only the app names is in uiData too, on a failed result as well, and not without a view", () => {
    const answer = (more: object) => event([{ functionResponse: { id: "c1", name: "get_weather", response: { content: [], structuredContent: { sun: true }, ...more } } }]);
    const done = (toolView: () => typeof VIEW | undefined, more: object = {}) => [call, answer(more)].flatMap((e) => createAdkNormalizer({ toolView }).push(e)).find((e) => e.type === "tool.done");
    expect(done(() => VIEW)).toMatchObject({ uiData: { sun: true }, structuredContent: { sun: true } });
    expect(done(() => VIEW, { isError: true })).toMatchObject({ outcome: "error", uiData: { sun: true } });
    expect(done(() => undefined)).not.toHaveProperty("uiData");
  });

  it("without the option nothing changes, and a wrong one is named at once", () => {
    const n = createAdkNormalizer({ invokeId: "x" });
    const events = [call, result].flatMap((e) => n.push(e));
    expect(views(events)).toEqual([["tool.start", undefined], ["tool.done", undefined]]);
    expect(() => createAdkNormalizer({ toolView: "ui://weather/card" } as never)).toThrow("toolView");
    expect(() => createAdkNormalizer({ toolViews: () => VIEW } as never)).toThrow("toolView");
  });

  it("a view that fails does not stop the stream, and a client reads it to the end", () => {
    const onToolViewProblem = vi.fn();
    const n = createAdkNormalizer({ toolView: () => { throw new Error("secret"); }, onToolViewProblem, hostCompletion: true });
    const reader = new Reducer();
    for (const e of [...[call, result, event([{ text: "Sunny." }]), { type: "__host_complete__" }].flatMap((x) => n.push(x)), ...n.flush()]) reader.push(e);
    expect(reader.needsResync).toBe(false);
    expect(onToolViewProblem).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onToolViewProblem.mock.calls)).not.toContain("secret");
  });

  it("an event that throws when it is read does not stop it either", () => {
    const n = createAdkNormalizer({ toolView: () => VIEW });
    expect(() => n.push({ get content(): never { throw new Error("no"); }, invocationId: "i" })).not.toThrow();
    expect(views([call, result].flatMap((e) => n.push(e)))).toEqual([["tool.start", VIEW], ["tool.done", VIEW]]);
  });
});
