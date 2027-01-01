/**
 * The shared cases for a call that had its yes when the server stopped, on the real Claude Code with a scripted model.
 * Claude Code is killed while the approved tool runs, or when its result has just been shown. What then goes on is the README's own example, as printed.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSdkMcpServer, type Options, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeGiven, type ClaudePause, createClaudeInput, createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import type { AgEvent, AgGiven, AgHostWord, AgMessage, AgPausedAsk } from "@silverprotocol/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { problemsAfterANo, problemsAfterTheResult, problemsOf, problemsWhenAskedAgain, RESTART_CASES, type RestartSceneAfterTheResult, type RestartSceneAskedAgain, SAVED } from "./restart-cases.js";

interface Store {
  paused(): Promise<readonly (string | ClaudePause)[]>;
  remember(callId: string): Promise<void>;
  save(pause: ClaudePause): Promise<void>;
}
interface Example {
  start(messages: AgMessage[], options: Options, store: Store): AsyncIterable<AgEvent>;
  goOn(pause: ClaudePause, answers: readonly ClaudeGiven[], host: AgHostWord, options: Options, store: Store): AsyncIterable<AgEvent>;
  askAgain(pause: ClaudePause, keys: readonly string[], store: Store): AsyncIterable<AgEvent>;
}
const readme = readFileSync(new URL("../../claude-agent-sdk/README.md", import.meta.url), "utf8");
const [printed = ""] = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("function* goOn("));
/** The example with the app's own tools of a client, and without its long wait where the session has nothing paused. */
function example(clientTools: readonly string[]): Example {
  const code = stripTypeScriptTypes(printed).replace(/^import .*$/gm, "").replace(/^export /gm, "").replace("60_000", "2_500");
  expect(code).toContain("2_500");
  const make: unknown = new Function("query", "createClaudeInput", "createClaudeNormalizer", `${code}\nreturn { start, goOn, askAgain };`)(
    query, (setup: object) => createClaudeInput({ ...setup, clientTools, clientCalls: true }), createClaudeNormalizer);
  return make as Example;
}

type Kind = "a tool of an MCP server of its own" | "a tool in the app's process" | "a tool that the client runs";
const Paused = z.object({ id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) });
/** The client names the input whose run paused. */
const forInput = (given: readonly AgGiven[]): ClaudeGiven[] => given.map((one) => ({ ...one, forInputId: "m" }));
const NAME = "mcp__app__pay";
const CALL = "toolu_pay";
/** What the model got, and how often the tool worked. The tool can hang, so that Claude Code dies while it runs. */
const seen = { model: "", last: "", calls: 0, runs: 0, hangs: false, started: () => {} };
const servers: Server[] = [];
let home = "";
let modelUrl = "";
let toolUrl = "";

/** The tool's work. */
async function work(): Promise<string> {
  seen.runs++;
  seen.started();
  if (seen.hangs) await new Promise(() => {});
  return "paid";
}
async function serve(answer: (body: string) => Promise<{ type: string; text: string } | undefined>): Promise<string> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => void (req.method === "POST" ? answer(raw) : Promise.resolve(undefined)).then((a) => (a === undefined ? res.writeHead(404).end() : res.writeHead(200, { "content-type": a.type }).end(a.text))));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "sp-restart-"));
  let messages = 0;
  modelUrl = await serve(async (body) => {
    if (!body.includes('"stream":true')) return undefined;
    seen.model = body;
    seen.calls++;
    const events: object[] = [{ type: "message_start", message: { id: `msg_${++messages}`, type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }];
    const isFirst = !body.includes(CALL);
    if (isFirst) events.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: CALL, name: NAME, input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"amount":5}' } });
    else events.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } });
    events.push({ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: isFirst ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" });
    return { type: "text/event-stream", text: events.map((e) => `event: ${String(Reflect.get(e, "type"))}\ndata: ${JSON.stringify(e)}\n\n`).join("") };
  });
  toolUrl = await serve(async (body) => {
    const { id, method, params }: { id?: number; method: string; params?: { protocolVersion?: string } } = JSON.parse(body);
    const result = method === "initialize" ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "app", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "pay", description: "Pays.", inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] } }] }
      : method === "tools/call" ? { content: [{ type: "text", text: await work() }] } : {};
    return { type: "application/json", text: JSON.stringify(id === undefined ? {} : { jsonrpc: "2.0", id, result }) };
  });
});
afterAll(async () => {
  for (const server of servers) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/**
 * Claude Code paused at the call, got the answer, and died: while the tool ran, or at the moment when the stream had
 * shown its result. The app loads what it saved.
 */
async function afterStop(kind: Kind, isShown = false, isNo = false): Promise<RestartSceneAfterTheResult & RestartSceneAskedAgain & { askId: string; withoutProtection(): Promise<number>; ruleAllows(): Promise<{ runs: number; closedAs: string | undefined }> }> {
  const isClients = kind === "a tool that the client runs";
  const { start, goOn, askAgain } = example(isClients ? [NAME] : []);
  let pause: ClaudePause | undefined;
  let kill = () => {};
  const options = (): Options => {
    // The handler of a client's tool gives back the result of the step that the app has just saved.
    const handler = async () => {
      const step = pause?.type === "parked" && isClients && !seen.hangs ? pause.resumedWith : undefined;
      return step?.type === "parked" && step.result !== undefined ? step.result : { content: [{ type: "text" as const, text: await work() }] };
    };
    return {
      cwd: home,
      model: "claude-sonnet-5-5",
      tools: [],
      settingSources: [],
      mcpServers: { app: kind === "a tool of an MCP server of its own" ? { type: "http", url: toolUrl, alwaysLoad: true } : createSdkMcpServer({ name: "app", version: "1", tools: [tool("pay", "Pays.", { amount: z.number() }, handler)] }) },
      env: { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: "scripted", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0" },
      spawnClaudeCodeProcess: ({ command, args, cwd, env }) => {
        const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
        kill = () => void child.kill("SIGKILL");
        return child;
      },
    };
  };
  let session = "";
  const ids = new Set<string>();
  const store: Store = { paused: async () => (pause?.type === "parked" ? [...[...ids].filter((id) => pause?.type !== "parked" || id !== pause.call.id), pause] : [...ids]), remember: async (id) => void ids.add(id), save: async (next) => void (pause = next) };

  for await (const e of start([{ id: "m", role: "user", content: [{ type: "text", text: "Pay." }] }], options(), store)) {
    const call: unknown = e.type === "ext.anthropic.result-meta" ? Reflect.get(e, "deferredToolUse") : undefined;
    if (e.type === "turn.start") session = String(e.threadId);
    if (call !== undefined) pause = { type: "parked", sessionId: session, call: Paused.parse(call), inputIds: ["m"] };
  }
  if (pause === undefined) throw new Error("no pause");
  const convert = createClaudeInput({ clientTools: isClients ? [NAME] : [], clientCalls: true });
  const [ask] = convert.openAsks(pause);
  const first: AgGiven[] = isClients ? [{ results: [{ toolCallId: CALL, content: [{ type: "text", text: "from the client" }] }] }] : [{ answers: [{ askId: ask?.ask.askId ?? "", status: "resolved" }] }];
  let before = { runs: 0, shown: "" };
  /** The answer goes in, and Claude Code dies: while the tool runs, or when its result is shown. Then all is loaded again. */
  const stopAfter = async (given: readonly AgGiven[]) => {
    [seen.hangs, seen.runs] = [!isShown, 0];
    let shown = "";
    const running = new Promise<void>((resolve) => { seen.started = resolve; });
    const run = (async () => {
      if (pause !== undefined) for await (const e of goOn(pause, forInput(given), { started: [] }, options(), store)) if (isShown && e.type === "tool.done" && e.toolCallId === CALL && e.outcome === "ok") {
        kill();
        shown = JSON.stringify(e.content);
        return;
      }
    })().catch(() => {});
    if (!isShown) {
      await running;
      await new Promise((resolve) => setTimeout(resolve, 300));
      kill();
    }
    await run;
    before = { runs: seen.runs, shown };
    seen.hangs = false;
    seen.started = () => {};
    pause = structuredClone(pause);
  };
  if (isNo && pause.type === "parked") {
    // The no was saved, and the server stopped before the run went on.
    pause = { ...pause, resumedWith: convert.answers(pause, forInput([{ answers: [{ askId: ask?.ask.askId ?? "", status: "declined" }] }]), { started: [] }).native };
  } else await stopAfter(first);
  // Claude Code can win the race and save the result first. Then nothing is left to go wrong, so this takes the other case.
  if (isShown && savedSession(session).includes('"tool_result"')) return afterStop(kind, isShown);
  const loaded = structuredClone(pause);
  pause = loaded;

  return {
    askId: ask?.ask.askId ?? "",
    open: convert.openAsks(loaded),
    check: (given, host) => convert.check(loaded, forInput(given), host),
    resume: async (given, host) => {
      seen.runs = 0;
      seen.last = seen.model;
      seen.model = "";
      let closedAs: string | undefined;
      for await (const e of goOn(pause ?? loaded, forInput(given), host, options(), store)) if (e.type === "tool.done" && e.toolCallId === CALL) closedAs = String(e.outcome);
      return { runs: seen.runs, modelSaw: seen.model, closedAs };
    },
    saved: { content: [{ type: "text", text: SAVED }], isError: false },
    before,
    // As the README says: first the open call, then the message.
    nextMessage: async () => {
      seen.runs = 0;
      const key = convert.openAsks(loaded)[0]?.key ?? "";
      for await (const _ of goOn(loaded, [], { started: [key] }, options(), store));
      for await (const _ of start([{ id: "n", role: "user", content: [{ type: "text", text: "Go on." }] }], { ...options(), resume: session }, store));
      return { runs: seen.runs };
    },
    stopsAgainAfter: stopAfter,
    openNow: () => convert.openAsks(pause ?? loaded),
    state: () => JSON.stringify(pause),
    askAgain: async (keys) => {
      [seen.runs, seen.calls] = [0, 0];
      const asks: AgPausedAsk[] = [];
      let turnId = "";
      for await (const e of askAgain(pause ?? loaded, keys, store)) if (e.type === "turn.done") {
        const outcome = z.object({ type: z.literal("paused"), asks: z.array(z.custom<AgPausedAsk>()) }).safeParse(e.outcome);
        if (outcome.success) [turnId] = [String(e.turnId), asks.push(...outcome.data.asks)];
      }
      return { turnId, asks, runs: seen.runs, modelCalls: seen.calls };
    },
    // The person writes at once, and the app's rules allow the tool. Only the callbacks of the example stand in between.
    ruleAllows: async () => {
      seen.runs = 0;
      let closedAs: string | undefined;
      for await (const e of start([{ id: "n", role: "user", content: [{ type: "text", text: "Go on." }] }], { ...options(), resume: session, allowedTools: [NAME] }, store)) if (e.type === "tool.done" && e.toolCallId === CALL) closedAs = String(e.outcome);
      return { runs: seen.runs, closedAs };
    },
    withoutProtection: async () => {
      seen.runs = 0;
      for await (const _ of query({ prompt: "Go on.", options: { ...options(), resume: session, allowedTools: [NAME] } }));
      return seen.runs;
    },
  };
}

/** What Claude Code has saved of a session. */
function savedSession(id: string): string {
  const file = readdirSync(home, { recursive: true, encoding: "utf8" }).find((name) => name.endsWith(`${id}.jsonl`));
  return file === undefined ? "" : readFileSync(join(home, file), "utf8");
}

describe.each<Kind>(["a tool of an MCP server of its own", "a tool in the app's process", "a tool that the client runs"])("Claude Code died while it ran %s", (kind) => {
  it.each(RESTART_CASES)("$title", async (one) => {
    const problems = await problemsOf(one, await afterStop(kind));
    const isClients = kind === "a tool that the client runs";
    const known = one.title.startsWith("the app has the result") && !isClients
      ? ["refused: not-offered"] // Claude Code runs these itself: a yes would run the tool again, and a no can't carry a result
      : [];
    expect(problems).toEqual(known);
  }, 60_000);
});

describe.each<Kind>(["a tool of an MCP server of its own", "a tool in the app's process"])("Claude Code died right after the result of %s was shown", (kind) => {
  it("the tool never runs a second time, whatever comes next", async () => {
    expect(await problemsAfterTheResult(() => afterStop(kind, true))).toEqual([]);
  }, 180_000);
  it("control: a message to a session whose call is not settled runs it again", async () => {
    const scene = await afterStop(kind, true);
    expect(scene.before.runs).toBe(1);
    expect(await scene.withoutProtection()).toBe(1);
  }, 60_000);
});

describe.each<Kind>(["a tool of an MCP server of its own", "a tool in the app's process"])("the app knows what became of an answer to %s", (kind) => {
  it("the call had not started: the person is asked again, and only the new yes runs it, once", async () => {
    expect(await problemsWhenAskedAgain(() => afterStop(kind))).toEqual([]);
  }, 180_000);
  it("the person had said no: it stays a no", async () => {
    expect(await problemsAfterANo(async () => {
      const scene = await afterStop(kind, false, true);
      return { scene, askId: scene.askId };
    })).toEqual([]);
  }, 180_000);
  it("the person writes instead, and the app's rules allow the tool: the old call doesn't run, and nothing says that somebody refused", async () => {
    expect(await (await afterStop(kind)).ruleAllows()).toEqual({ runs: 0, closedAs: "error" });
  }, 60_000);
});
