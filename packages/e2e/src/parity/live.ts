/**
 * The same scenarios with real models. The engines stay as they are: a relay
 * stands where the scripted model stands, and passes each request on to the
 * provider. An engine never sees a key, and the relay stops when the money that
 * was agreed is spent.
 *
 * A real model chooses its own words, so only what a user would notice of the
 * run is compared, and with the same engine's scripted run: what is a known
 * difference there is none here.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { View } from "./client.js";
import type { Conversation } from "./engines.js";

/** US dollars for a million tokens, from the providers' price pages, 28 December 2026. Anything else is refused. */
export const PRICES: { readonly [model: string]: { readonly input: number; readonly output: number } } = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "gpt-6.1-terra": { input: 1, output: 5 },
  "gemini-3.8-flash": { input: 1.5, output: 7.5 }, // the price from 1 January on; until then it is half
};
/** Headers that hold a key or belong to one connection. */
const OWN = /^(authorization|proxy-.*|x-api-key|x-goog-api-key|cookie|set-cookie|host|connection|keep-alive|content-length|content-encoding|transfer-encoding|accept-encoding|te|trailer|upgrade|expect)$/;
/** What one reply can cost at most, for the check before it is asked for. */
const LONGEST_REPLY = 8_000;

interface Provider {
  is(path: string): boolean;
  base: string;
  path(path: string): string;
  auth(key: string): Record<string, string>;
}
const PROVIDERS = {
  anthropic: { is: (p) => /\/messages(\?|$)/.test(p), base: "https://api.anthropic.com", path: (p) => `/v1/messages${p.includes("?") ? p.slice(p.indexOf("?")) : ""}`, auth: (key) => ({ "x-api-key": key }) },
  openai: { is: (p) => /\/responses(\?|$)/.test(p), base: "https://api.openai.com", path: () => "/v1/responses", auth: (key) => ({ authorization: `Bearer ${key}` }) },
  google: { is: (p) => /\/models\/[\w.-]+:(streamG|g)enerateContent/.test(p), base: "https://generativelanguage.googleapis.com", path: (p) => p.replace(/([?&])key=[^&]*&?/, "$1"), auth: (key) => ({ "x-goog-api-key": key }) },
} as const satisfies Record<string, Provider>;
export type ProviderName = keyof typeof PROVIDERS;

export interface Relay {
  url: string;
  /** In dollars, by the tokens that the providers reported. */
  spent(): number;
  calls(): number;
  /** Requests that were not passed on, and why. */
  refused(): readonly string[];
  close(): Promise<void>;
}

/** The highest count of each kind in a reply: a stream repeats and raises them. */
function tokensOf(reply: string): { input: number; output: number } {
  const most = (names: readonly string[]): number => names.reduce((sum, name) => sum + Math.max(0, ...[...reply.matchAll(new RegExp(`"${name}":\\s*(\\d+)`, "g"))].map((m) => Number(m[1]))), 0);
  return {
    input: most(["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "promptTokenCount", "toolUsePromptTokenCount"]),
    output: most(["output_tokens", "candidatesTokenCount", "thoughtsTokenCount"]),
  };
}

export async function startRelay(o: { keys: Partial<Record<ProviderName, string>>; dollars: number; /** for the test of the relay itself */ base?: string; /** For a recording only (proxy.ts): every header goes both ways, but for keys, cookies and the connection's own. Claude Code
   *  sends `user-agent`, `x-app`, `x-claude-code-*` and `x-stainless-*` beside `anthropic-*`. The
   *  provider should see what it sees without the relay, and the client the whole answer. */ everyHeader?: boolean }): Promise<Relay> {
  let spent = 0;
  let reserved = 0;
  let calls = 0;
  const refused: string[] = [];
  const answer = async (req: IncomingMessage, res: ServerResponse, raw: Buffer): Promise<void> => {
    const path = req.url ?? "";
    const no = (why: string): void => {
      refused.push(why);
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "permission_error", code: 403, status: "PERMISSION_DENIED", message: why } }));
    };
    const [name, provider] = (Object.entries(PROVIDERS) as [ProviderName, Provider][]).find(([, p]) => p.is(path)) ?? [];
    if (req.method !== "POST" || name === undefined || provider === undefined) return no("The relay passes on requests for a model's reply only.");
    const key = o.keys[name];
    if (key === undefined || key === "") return no(`There is no key for ${name}.`);
    const model = /\/models\/([\w.-]+):/.exec(path)?.[1] ?? String((JSON.parse(raw.toString()) as { model?: unknown }).model);
    const price = PRICES[model];
    if (price === undefined) return no(`The relay knows no price for ${model}.`);
    const most = (raw.length / 2.5 / 1e6) * price.input + (LONGEST_REPLY / 1e6) * price.output;
    if (spent + reserved + most > o.dollars) return no("The money agreed for this run is spent.");
    reserved += most;
    calls++;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    let reply = "";
    try {
      const headers = Object.fromEntries(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" && (o.everyHeader === true ? !OWN.test(k) : /^(content-type|accept|anthropic-|openai-|x-goog-api-client)/.test(k)) ? [[k, v]] : [])));
      const upstream = await fetch((o.base ?? provider.base) + (o.base === undefined ? provider.path(path) : path), { method: "POST", headers: { ...headers, ...provider.auth(key) }, body: new Uint8Array(raw), signal: gone.signal, redirect: "error" }); // the key goes nowhere else
      const back = o.everyHeader === true ? Object.fromEntries([...upstream.headers].filter(([k]) => !OWN.test(k))) : {};
      res.writeHead(upstream.status, { ...back, "content-type": upstream.headers.get("content-type") ?? "application/json" });
      const decoder = new TextDecoder();
      for await (const piece of upstream.body ?? []) {
        reply += decoder.decode(piece as Uint8Array, { stream: true });
        res.write(piece);
      }
    } catch {
      // The engine gave up, or the provider did. The engine sees the broken connection.
    } finally {
      const { input, output } = tokensOf(reply);
      // A stream that was cut off names no final count: then the reservation stands as the cost.
      spent += output === 0 || gone.signal.aborted ? most : (input * price.input + output * price.output) / 1e6;
      reserved -= most;
      res.end();
    }
  };
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => void answer(req, res, Buffer.concat(parts)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    spent: () => spent,
    calls: () => calls,
    refused: () => refused,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** What a user notices of a run, whatever words the model chose and however often it called the tool. */
export function shapeOf(view: View) {
  const cards = view.timeline.flatMap((t) => (t.kind === "tool" ? [`${t.name}: ${t.status}${t.result === "" ? "" : ", with a result"}${t.pictures > 0 ? ", with a picture" : ""}`] : []));
  return {
    ended: view.ended,
    finishReason: view.finishReason,
    finishedTooEarly: view.finishedTooEarly > 0,
    needsResync: view.needsResync,
    failed: view.error !== undefined,
    cards: [...new Set(cards)].sort(),
    waitingFor: view.waitingFor.map((w) => `${w.kind} on ${w.card}`).sort(),
    cited: view.citations > 0,
    thinking: view.timeline.some((t) => t.kind === "thinking" && t.text !== ""),
    answered: view.timeline.at(-1)?.kind === "text",
    counted: view.tokens.input > 0 && view.tokens.output > 0,
  };
}

/** The scenarios a real model can play, with a message that leaves it no choice where the script decides. A refusal of
 *  the provider and an answer with sources can't be asked for. */
export const LIVE: { readonly [scenario: string]: Partial<Conversation> } = {
  text: { message: "Say hello in one short sentence. Use no tool." },
  tool: {},
  "tool-error": { message: "What is the weather in Turin? Ask the tool once; if it fails, tell me so." },
  approval: {},
  parallel: { message: "What is the weather in Turin and in Oslo? Ask for both cities at the same time." },
  denied: { message: "What is the weather in Turin? If you may not look it up, just say so." },
  thinking: { message: "A train leaves at 9:40 and takes 95 minutes, with 12 minutes of delay. When does it arrive? Think first, use no tool, and answer in one sentence." },
  cancel: { message: "Tell me the history of Turin in about 400 words. Use no tool." },
  picture: { message: "Show me Turin with the weather tool, then describe it in one sentence." },
  helper: { message: "What is the weather in Turin? Give this to the helper." },
  "helper-approval": { message: "What is the weather in Turin? Give this to the helper." },
  late: {},
  "step-limit": {},
  "two-messages": { message: "Say hello in one short sentence. Use no tool.", then: "What is the weather in Oslo?" },
  meanwhile: { meanwhile: "Please give the answer in Fahrenheit." },
};
