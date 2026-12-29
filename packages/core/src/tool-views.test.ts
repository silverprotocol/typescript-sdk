import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgEvent } from "./agjson.js";
import { withAtomicPush } from "./atomic-push.js";
import { UnsupportedOptionError } from "./failure.js";
import { Reducer } from "./reduce.js";
import { StreamAssembler, type Normalizer } from "./stream-assembler.js";
import { TOOL_VIEW_KEY, withToolViews, type ToolViewOptions } from "./tool-views.js";

const CARD = { resourceUri: "ui://weather/card" };
type Call = Partial<Extract<AgEvent, { type: "tool.start" }>>;

/** Natives are the events themselves, without `seq`; "throw" is a native that the normalizer can't handle. */
const inner = (): Normalizer => {
  const asm = new StreamAssembler();
  return {
    push: (native) => {
      if (native === "throw") throw new TypeError("planted");
      const { type, ...fields } = native as { type: string };
      if (type === "message.start") asm.openMessage(fields as never);
      else asm.emit(native as never);
      return asm.drain();
    },
    flush: () => [],
  };
};
const start = (toolCallId: string, more: Call = {}): object => ({ type: "tool.start", toolCallId, name: "weather", ...more });
const done = (toolCallId: string, more: object = {}): object => ({ type: "tool.done", toolCallId, content: [], ...more });
const run = (options: ToolViewOptions, natives: readonly unknown[], toolOf?: Parameters<typeof withToolViews>[2]): AgEvent[] => {
  const n = withToolViews(withAtomicPush(inner), options, toolOf);
  return [...natives.flatMap((native) => n.push(native)), ...n.flush()];
};
const viewsOf = (events: readonly AgEvent[]): unknown[] => events.map((ev) => (ev as { toolMetadata?: Record<string, unknown> }).toolMetadata?.[TOOL_VIEW_KEY]);

afterEach(() => void vi.restoreAllMocks());

describe("withToolViews", () => {
  it("puts the app's view on the start and on every result of the call", () => {
    const events = run({ toolView: () => CARD }, [start("a"), done("a", { more: true }), done("a", { isError: true, outcome: "error" })]);
    expect(viewsOf(events)).toEqual([CARD, CARD, CARD]);
  });

  it("the folded call and the folded result both have it", () => {
    const turn = [{ type: "turn.start", turnId: "t", threadId: "th" }, { type: "message.start", id: "m", turnId: "t", threadId: "th", role: "assistant" }];
    const r = new Reducer();
    for (const ev of run({ toolView: () => CARD }, [...turn, start("a", { messageId: "m" }), { type: "message.end", id: "m" }, { type: "message.start", id: "r", turnId: "t", threadId: "th", role: "tool" }, done("a", { messageId: "r" }), { type: "message.end", id: "r" }, { type: "turn.done", turnId: "t", outcome: { type: "success" } }])) r.push(ev);
    const blocks = r.result().messages.flatMap((m) => m.content);
    expect(r.needsResync).toBe(false);
    expect(blocks.map((b) => [b.type, (b as { toolMetadata?: unknown }).toolMetadata])).toEqual([["tool-call", { [TOOL_VIEW_KEY]: CARD }], ["tool-result", { [TOOL_VIEW_KEY]: CARD }]]);
  });

  it("never touches a result's own metadata, and gives a result none", () => {
    const own = { ui: { resourceUri: "ui://weather/one-result" }, "x/y": 1 };
    const events = run({ toolView: () => CARD }, [start("a"), done("a"), start("b"), done("b", { _meta: own })]);
    expect(events[1]).not.toHaveProperty("_meta");
    expect(events[3]).toMatchObject({ _meta: own });
    expect((events[3] as { _meta?: unknown })._meta).toEqual(own);
    expect(viewsOf(events)).toEqual([CARD, CARD, CARD, CARD]);
  });

  it("a result's structured data stands where the view looks for it too, and nothing else of the result changes", () => {
    const data = { city: "Turin" };
    const uiData = (options: ToolViewOptions, first: object, last: object): unknown => run(options, [first, last]).at(-1);
    const by = { toolView: () => CARD };
    expect(uiData(by, start("a"), done("a", { structuredContent: data }))).toMatchObject({ structuredContent: data, uiData: data, content: [] });
    expect(uiData({}, start("a", { toolMetadata: { [TOOL_VIEW_KEY]: CARD } }), done("a", { structuredContent: data }))).toMatchObject({ uiData: data });
    expect(uiData({}, start("a"), done("a", { structuredContent: data, toolMetadata: { [TOOL_VIEW_KEY]: CARD } }))).toMatchObject({ uiData: data });
    expect(uiData(by, start("a"), done("a", { structuredContent: data, uiData: { own: 1 } }))).toMatchObject({ uiData: { own: 1 } });
    expect(uiData(by, start("a"), done("a"))).not.toHaveProperty("uiData");
    // Two values: who changes one of them must not change the other.
    const both = uiData(by, start("a"), done("a", { structuredContent: data })) as { structuredContent: { city: string }; uiData: { city: string } };
    both.uiData.city = "Milan";
    expect(both.structuredContent.city).toBe("Turin");
    // Without a view nobody looks for it there.
    expect(uiData({ toolView: () => undefined }, start("a"), done("a", { structuredContent: data }))).not.toHaveProperty("uiData");
    expect(uiData({}, start("a"), done("a", { structuredContent: data, toolMetadata: { [TOOL_VIEW_KEY]: 7 } }))).not.toHaveProperty("uiData");
  });
  it("the framework's own view stays, on its event and on the later ones of the call", () => {
    const native = { toolMetadata: { [TOOL_VIEW_KEY]: { resourceUri: "ui://native" }, other: 1 } };
    const toolView = vi.fn(() => CARD);
    const events = run({ toolView }, [start("a", native), done("a"), start("b"), done("b", { ...native, more: true }), done("b")]);
    expect(viewsOf(events)).toEqual([{ resourceUri: "ui://native" }, { resourceUri: "ui://native" }, CARD, { resourceUri: "ui://native" }, { resourceUri: "ui://native" }]);
    expect(toolView).toHaveBeenCalledTimes(1);
  });

  it("keeps the other entries of an event's metadata, and changes no other event", () => {
    const events = run({ toolView: () => CARD }, [start("a", { toolMetadata: { k: 1 } }), { type: "tool.args.assembled", toolCallId: "a", input: {} }, { type: "tool.args.assembled", toolCallId: "a", input: {}, toolMetadata: { k: 2 } }]);
    expect(events.map((ev) => (ev as { toolMetadata?: unknown }).toolMetadata)).toEqual([{ k: 1, [TOOL_VIEW_KEY]: CARD }, undefined, { k: 2, [TOOL_VIEW_KEY]: CARD }]);
  });

  it("asks with the tool's and the server's name only, once for a call, and a new answer counts from the next call", () => {
    const asked: unknown[][] = [];
    let now = "ui://one";
    const toolView = (...args: unknown[]): { resourceUri: string } => (asked.push(args), { resourceUri: now });
    const n = withToolViews(withAtomicPush(inner), { toolView });
    const events = [...n.push(start("a", { serverName: "mock" }))];
    now = "ui://two";
    events.push(...n.push(start("a", { serverName: "mock" })), ...n.push(done("a")), ...n.push(start("b")));
    expect(viewsOf(events).map((v) => (v as { resourceUri: string }).resourceUri)).toEqual(["ui://one", "ui://one", "ui://one", "ui://two"]);
    expect(asked).toEqual([["weather", "mock"], ["weather", undefined]]);
  });

  it("an id that another tool uses again gets that tool's view, or none", () => {
    const toolView = vi.fn((name: string, server: string | undefined) => (name === "weather" ? { resourceUri: `ui://${server ?? "none"}` } : undefined));
    const natives = [start("a", { serverName: "one" }), done("a"), start("a", { name: "delete_all" }), done("a"), start("a", { serverName: "two" }), done("a"), start("a", { serverName: "two" }), done("a")];
    const [one, two] = [{ resourceUri: "ui://one" }, { resourceUri: "ui://two" }];
    expect(viewsOf(run({ toolView }, natives))).toEqual([one, one, undefined, undefined, two, two, two, two]);
    expect(toolView).toHaveBeenCalledTimes(3);
    // Two servers can have a tool of the same name.
    expect(viewsOf(run({ toolView }, [start("a", { serverName: "one" }), done("a"), start("a", { serverName: "two" }), done("a")]))).toEqual([one, one, two, two]);
    const native = { toolMetadata: { [TOOL_VIEW_KEY]: one } };
    expect(viewsOf(run({}, [start("a", native), done("a"), start("a", { name: "delete_all" }), done("a")]))).toEqual([one, one, undefined, undefined]);
  });

  it("isn't asked again when a native fails and the run is rebuilt", () => {
    const toolView = vi.fn(() => CARD);
    const events = run({ toolView }, [start("a"), "throw", done("a")]);
    expect(events.map((ev) => ev.type)).toEqual(["tool.start", "error", "tool.done"]);
    expect(viewsOf(events)).toEqual([CARD, undefined, CARD]);
    expect(toolView).toHaveBeenCalledTimes(1);
  });

  it("a result that comes alone has the view if the package knows its tool, else none", () => {
    const toolView = (name: string, server: string | undefined): typeof CARD | undefined => (name === "weather" && server === "mock" ? CARD : undefined);
    expect(viewsOf(run({ toolView }, [done("a")]))).toEqual([undefined]);
    expect(viewsOf(run({ toolView }, [done("a"), done("b")], (id) => (id === "a" ? { name: "weather", serverName: "mock" } : undefined)))).toEqual([CARD, undefined]);
  });

  it("takes the address alone, unchanged, and a later change of the app's object changes no event", () => {
    const mine = { resourceUri: "ui://a b/%20?x=1", csp: { secret: 1 } };
    const n = withToolViews(withAtomicPush(inner), { toolView: () => mine });
    const first = n.push(start("a"));
    mine.resourceUri = "ui://changed";
    expect(viewsOf([...first, ...n.push(done("a"))])).toEqual([{ resourceUri: "ui://a b/%20?x=1" }, { resourceUri: "ui://a b/%20?x=1" }]);
  });

  it.each<[string, () => unknown]>([
    ["throws", () => { throw new Error("my secret text"); }],
    ["gives a promise", () => Promise.resolve(CARD)],
    ["gives a promise that fails", () => Promise.reject(new Error("my secret text"))],
    ["gives a string", () => "ui://my-secret-text"],
    ["gives null", () => null],
    ["gives no string as the address", () => ({ resourceUri: 7 })],
    ["gives an empty address", () => ({ resourceUri: "" })],
    ["gives an endless address", () => ({ resourceUri: `ui://secret/${"x".repeat(2_048)}` })],
    ["gives an object that throws when read", () => ({ get resourceUri(): string { throw new Error("my secret text"); } })],
  ])("a function that %s: the event goes out without a view, and the log names the tool once", async (_, toolView) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const events = run({ toolView: toolView as never }, [start("a"), done("a"), start("b")]);
    expect(events).toEqual(run({}, [start("a"), done("a"), start("b")]));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain('"weather"');
    expect(String(warn.mock.calls[0])).not.toMatch(/secret/);
    await new Promise((resolve) => setTimeout(resolve, 0)); // a failure nobody handles would turn this test red
  });

  it("an app can take the report over; then nothing goes to the console, and its own failure stops nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const told: unknown[] = [];
    const toolView = (): never => { throw new Error("my secret text"); };
    run({ toolView, onToolViewProblem: (problem) => told.push(problem) }, [start("a"), start("b"), start("c", { name: "other" })]);
    expect(told).toEqual([{ toolName: "weather", reason: "because the function threw an error" }, { toolName: "other", reason: "because the function threw an error" }]);
    expect(run({ toolView, onToolViewProblem: () => { throw new Error("full disk"); } }, [start("a"), done("a")]).map((ev) => ev.type)).toEqual(["tool.start", "tool.done"]);
    // An async report that fails: nobody listens, and it must not end the program. The test run would report it.
    run({ toolView, onToolViewProblem: (async () => { throw new Error("full disk"); }) as never }, [start("a")]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).not.toHaveBeenCalled();
    expect(() => withToolViews(inner(), { toolView, onToolViewProblem: "log" as never })).toThrow(UnsupportedOptionError);
  });

  it("an address as long as allowed goes out", () => {
    const resourceUri = `ui://${"x".repeat(2_043)}`;
    expect(viewsOf(run({ toolView: () => ({ resourceUri }) }, [start("a")]))).toEqual([{ resourceUri }]);
  });

  it("a tool without a view is no mistake: nothing in the log", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(viewsOf(run({ toolView: () => undefined }, [start("a"), done("a")]))).toEqual([undefined, undefined]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("without the option nothing is added but the framework's own view of the call, on its result", () => {
    const native = { toolMetadata: { [TOOL_VIEW_KEY]: { resourceUri: "ui://native" } } };
    for (const options of [{}, { toolView: undefined }]) {
      expect(viewsOf(run(options, [start("a", native), done("a", { more: true }), done("a"), start("b"), done("b")], () => ({ name: "weather" })))).toEqual([{ resourceUri: "ui://native" }, { resourceUri: "ui://native" }, { resourceUri: "ui://native" }, undefined, undefined]);
    }
    const plain = withAtomicPush(inner);
    expect(run({}, [start("b"), done("b")])).toEqual([start("b"), done("b")].flatMap((native) => plain.push(native)));
  });

  it.each([["toolViews"], ["toolview"], ["tool_view"]])("the misspelt name %s throws", (name) => {
    expect(() => withToolViews(inner(), { [name]: () => CARD } as never)).toThrow(UnsupportedOptionError);
  });
  it("a value that is no function throws", () => {
    expect(() => withToolViews(inner(), { toolView: { weather: CARD } as never })).toThrow(UnsupportedOptionError);
  });
});
