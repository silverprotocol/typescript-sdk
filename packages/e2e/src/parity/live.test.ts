import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { AgEvent, toWire } from "@silverprotocol/core";
import { Client, type View } from "./client.js";
import { type Conversation, ENGINES, type EngineName } from "./engines.js";
import { LIVE, PRICES, type ProviderName, type Relay, shapeOf, startRelay } from "./live.js";
import { serveModel } from "./model.js";
import { type Scenario, SCENARIOS } from "./scenarios.js";
import { runsOn } from "./table.js";

const scenarios = SCENARIOS as Record<string, Scenario>;
const names = Object.keys(ENGINES) as EngineName[];
const views = async (engine: EngineName, url: string, c: Conversation): Promise<View[]> => {
  const client = new Client();
  return (await ENGINES[engine](url, c)).map((run) => {
    for (const e of run) expect(AgEvent.safeParse(toWire(e)).success, JSON.stringify(e)).toBe(true);
    return client.receive(run);
  });
};
const scripted = async (engine: EngineName, scenario: string): Promise<View[]> => {
  const s = scenarios[scenario]!;
  const model = await serveModel(s.replies, s.helperReplies, s.whenDone);
  try {
    return await views(engine, model.url, s.conversation);
  } finally {
    await model.close();
  }
};

describe("an answer that cites a document", () => {
  it("vercel-ai: a place in the document is a citation on the text, and the client counts it", async () => {
    const model = await serveModel([{ text: "Turin is in Italy.", quotes: "Turin is in Italy." }]);
    try {
      const [view] = await views("vercel-ai", model.url, { ...scenarios["text"]!.conversation, message: "Where is Turin? Cite the document.", document: "Turin is in Italy." });
      expect([view!.ended, view!.citations, view!.sources]).toEqual(["finished", 1, []]);
      expect(shapeOf(view!).cited).toBe(true);
      expect(shapeOf((await scripted("vercel-ai", "text"))[0]!).cited).toBe(false);
    } finally {
      await model.close();
    }
  }, 60_000);
});

describe("the relay, in front of the scripted model", () => {
  const FAKE = { anthropic: "fake-a", openai: "fake-o", google: "fake-g" };
  const through = async <T>(scenario: string, dollars: number, use: (relay: Relay) => Promise<T>): Promise<T> => {
    const model = await serveModel(scenarios[scenario]!.replies);
    const relay = await startRelay({ keys: FAKE, dollars, base: model.url });
    try {
      return await use(relay);
    } finally {
      await relay.close();
      await model.close();
    }
  };
  it.each(names)("%s: the run is the same as without it, and is counted", async (engine) => {
    await through("tool", 1, async (relay) => {
      expect(await views(engine, relay.url, scenarios["tool"]!.conversation)).toEqual(await scripted(engine, "tool"));
      expect([relay.calls(), relay.spent() > 0, relay.spent() < 0.01]).toEqual([2, true, true]);
    });
  }, 60_000);
  it("stops at the agreed sum, before it asks", async () => {
    await through("text", 0.000_01, async (relay) => {
      const [view] = await views("pi", relay.url, scenarios["text"]!.conversation);
      expect([view?.ended, relay.calls(), relay.spent()]).toEqual(["failed", 0, 0]);
      expect(relay.refused()[0]).toContain("spent");
    });
  }, 60_000);
  it("passes on nothing but a request for a reply of a model it has a price for, and only with a key", async () => {
    const relay = await startRelay({ keys: { anthropic: "fake-a" }, dollars: 1, base: "http://127.0.0.1:9" });
    const post = async (path: string, body: object): Promise<number> => (await fetch(relay.url + path, { method: "POST", body: JSON.stringify(body) })).status;
    expect(await post("/v1/files", {})).toBe(403);
    expect(await post("/v1/messages", { model: "claude-other" })).toBe(403);
    expect(await post("/v1/responses", { model: "gpt-6.1-terra" })).toBe(403);
    expect((await fetch(`${relay.url}/v1/messages`)).status).toBe(403);
    expect([relay.calls(), relay.refused().length]).toEqual([0, 4]);
    await relay.close();
  });
  it("sends the provider its own key and none of the engine's", async () => {
    const { createServer } = await import("node:http");
    const seen: string[] = [];
    const server = createServer((req, res) => { seen.push(JSON.stringify([req.url, req.headers])); res.end("{}"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const relay = await startRelay({ keys: FAKE, dollars: 1, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    await (await fetch(`${relay.url}/v1/messages`, { method: "POST", headers: { "x-api-key": "scripted", authorization: "Bearer scripted", cookie: "a=scripted" }, body: JSON.stringify({ model: "claude-haiku-5-5" }) })).text();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("fake-a");
    expect(seen[0]).not.toContain("scripted");
    await relay.close();
    server.close();
  });
  it("follows no redirect, so that a key goes to no other address", async () => {
    const { createServer } = await import("node:http");
    const port = (server: ReturnType<typeof createServer>): number => (server.address() as { port: number }).port;
    let reached = 0;
    const other = createServer((_, res) => { reached++; res.end("{}"); });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const server = createServer((_, res) => { res.writeHead(307, { location: `http://localhost:${port(other)}/` }); res.end(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const relay = await startRelay({ keys: FAKE, dollars: 1, base: `http://127.0.0.1:${port(server)}` });
    for (const [path, model] of [["/v1/messages", "claude-haiku-5-5"], ["/v1/responses", "gpt-6.1-terra"], ["/v1beta/models/gemini-3.8-flash:generateContent", ""]] as const) await fetch(relay.url + path, { method: "POST", body: JSON.stringify({ model }) }).then((r) => r.text()).catch(() => "");
    expect([relay.calls(), reached]).toEqual([3, 0]);
    await relay.close();
    for (const one of [server, other]) { one.closeAllConnections(); one.close(); }
  });
  it("every live scenario is one of the shared ones, and every engine's model has a price", () => {
    for (const name of Object.keys(LIVE)) expect(scenarios).toHaveProperty([name]);
    expect(Object.keys(PRICES)).toHaveLength(3);
  });
});

/**
 * PARITY_LIVE=<dollars>, with the providers' keys in the environment: the real
 * models. It costs money and needs a yes each time. PARITY_OUT=<file> writes
 * what was seen, without a word of the models.
 */
const dollars = Number(process.env["PARITY_LIVE"] ?? 0);
describe.runIf(dollars > 0)("the shared scenarios with real models", () => {
  const { ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, GOOGLE_API_KEY } = process.env;
  const keys: Partial<Record<ProviderName, string>> = { ...(ANTHROPIC_API_KEY ? { anthropic: ANTHROPIC_API_KEY } : {}), ...(OPENAI_API_KEY ? { openai: OPENAI_API_KEY } : {}), ...((GEMINI_API_KEY ?? GOOGLE_API_KEY) ? { google: (GEMINI_API_KEY ?? GOOGLE_API_KEY)! } : {}) };
  // From here on no engine can find them.
  if (dollars > 0) for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) delete process.env[name];
  const relay = dollars > 0 ? startRelay({ keys, dollars }) : undefined;
  const seen: { engine: string; scenario: string; same: boolean; scripted: object[]; live: object[] }[] = [];
  for (const engine of names) {
    for (const [scenario, changes] of Object.entries(LIVE)) {
      if (!runsOn(engine, scenario)) continue;
      it(`${engine}: ${scenarios[scenario]!.title}`, async () => {
        const want = (await scripted(engine, scenario)).map(shapeOf);
        const live = (await views(engine, (await relay!).url, { ...scenarios[scenario]!.conversation, ...changes })).map(shapeOf);
        seen.push({ engine, scenario, same: JSON.stringify(want) === JSON.stringify(live), scripted: want, live });
        expect(live).toEqual(want);
      }, 180_000);
    }
  }
  afterAll(async () => {
    const r = await relay!;
    console.log(`live: ${r.calls()} replies, ${r.spent().toFixed(4)} dollars, ${r.refused().length} not passed on`);
    if (process.env["PARITY_OUT"] !== undefined) writeFileSync(process.env["PARITY_OUT"], JSON.stringify({ dollars: r.spent(), calls: r.calls(), refused: r.refused(), seen }, null, 1));
    await r.close();
  });
});
