/**
 * Records what a real Pi `Agent` sends its listener, for src/recorded.test.ts.
 * Pi's own fake provider answers, so no key and no network are used.
 *
 *   node <this file> > agent.json
 *
 * Run it from a folder with @earendil-works/pi-agent-core and pi-ai installed.
 *
 * Each scene holds one list of pushes per run, in order: Pi's events with the
 * listener signal's state, and the host events a hook pushed.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const installed = (path) => import(pathToFileURL(`${process.cwd()}/node_modules/@earendil-works/${path}`).href);
const { Agent, runToolCall } = await installed("pi-agent-core/dist/index.js");
const faux = await installed("pi-ai/dist/providers/faux.js");
const { createAssistantMessageEventStream } = await installed("pi-ai/dist/utils/event-stream.js");
const { version } = JSON.parse(readFileSync("node_modules/@earendil-works/pi-agent-core/package.json", "utf8"));
const { fauxProvider, fauxAssistantMessage: am, fauxText: T, fauxThinking: K, fauxToolCall: C } = faux;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (text, more = {}) => ({ content: [{ type: "text", text }], details: { path: "/p" }, ...more });
const tool = (name, execute) => ({ name, label: name, description: name, parameters: { type: "object", properties: { x: { type: "number" } } }, execute });
const t = (execute = async () => ok("ran")) => [tool("t", execute)];
const USE = { stopReason: "toolUse" };
const one = (name = "t") => am([C(name, { x: 1 }, { id: "c1" })], USE);
const user = (content) => ({ role: "user", content, timestamp: 1 });
const ask = (toolCallId) => ({ type: "__host_ask__", ask: { askId: `ask_${toolCallId}`, kind: "approval", message: "Run it?", toolCallId } });
const deny = (toolCallId) => ({ type: "__host_denied__", toolCallId });
const park = (host) => ({ beforeToolCall: async ({ toolCall }) => (host.push(ask(toolCall.id)), { block: true, reason: "Waiting for approval", terminate: true }) });
/** A listener that throws once, at the first event that matches. */
const thrower = (type, id) => { let done = false; return (e) => { if (!done && e.type === type && (id === undefined || e.toolCallId === id)) { done = true; throw new Error("another listener threw"); } }; };

/** A provider stream written by hand, for what the fake provider never does. */
function scripted(events) {
  const s = createAssistantMessageEventStream();
  queueMicrotask(() => { for (const e of events) s.push(structuredClone(e)); s.end(); });
  return s;
}
const usage = { input: 100, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 107, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = (content, more = {}) => ({ ...am(content), api: "scripted", usage, timestamp: 1, ...more });

const scenes = [];
async function scene(name, { replies = [], tools = [], hooks = () => ({}), provider = {}, stream = {}, script, before = [], after = [], drive = (a) => a.prompt("hi") }) {
  const f = fauxProvider({ api: "faux", tokenSize: { min: 2, max: 2 }, ...provider });
  f.setResponses(replies);
  const runs = [[]];
  const host = {
    push: (e) => runs.at(-1).push({ event: structuredClone(e) }),
    nextRun: () => runs.push([]),
  };
  const agent = new Agent({ streamFn: script === undefined ? (m, c, o) => f.provider.streamSimple(m, c, { ...o, ...stream }) : () => scripted(script), initialState: { model: f.getModel(), tools }, ...hooks(host) });
  for (const l of before) agent.subscribe(l);
  agent.subscribe((event, signal) => void runs.at(-1).push({ event: JSON.parse(JSON.stringify(event)), aborted: signal.aborted }));
  for (const l of after) agent.subscribe(l);
  await drive(agent, host);
  await sleep(after.length > 0 ? 200 : 5);
  scenes.push({ name, runs });
}

await scene("text", { replies: [am("hello world")] });
await scene("reasoning, text, a tool with progress", { replies: [am([K("think a bit"), T("calling"), C("t", { x: 1 }, { id: "c1" })], USE), am("done")], tools: t(async (_i, _p, _s, update) => { update(ok("half")); await sleep(2); return ok("full", { structuredContent: { n: 1 } }); }) });
await scene("two tools, the second ends first", { replies: [am([C("slow", {}, { id: "s" }), C("fast", {}, { id: "f" })], USE), am("done")], tools: [tool("slow", async () => (await sleep(20), ok("slow"))), tool("fast", async () => ok("fast"))] });
await scene("blocked by a hook", { replies: [one(), am("ok")], tools: t(), hooks: () => ({ beforeToolCall: async () => ({ block: true, reason: "policy" }) }) });
await scene("refused by a person", { replies: [one(), am("ok")], tools: t(), hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => (host.push(deny(toolCall.id)), { block: true, reason: "no" }) }) });
let turn = 0;
await scene("refused once, then blocked by policy under the same id", { replies: [one(), one(), am("ok")], tools: t(), hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => { if (turn++ === 0) host.push(deny(toolCall.id)); return { block: true, reason: "no" }; } }) });
await scene("parked, then resumed with the result", { replies: [one(), am("thanks")], tools: t(), hooks: park, drive: async (a, host) => {
  await a.prompt("hi");
  host.nextRun();
  a.state.messages = a.state.messages.filter((m) => m.role !== "toolResult");
  await a.prompt([{ role: "toolResult", toolCallId: "c1", toolName: "t", content: [{ type: "text", text: "approved and run" }], isError: false, timestamp: 1 }]);
} });
const typed = t(async () => ok("ran after the yes", { structuredContent: { n: 7 } }));
await scene("parked, approved, then run by the host", { replies: [one(), am("thanks")], tools: typed, hooks: park, drive: async (a, host) => {
  await a.prompt("hi");
  host.nextRun();
  const assistantMessage = a.state.messages.find((m) => m.role === "assistant");
  a.state.messages = a.state.messages.filter((m) => m.role !== "toolResult");
  const [toolCall] = assistantMessage.content;
  const { result, isError } = await runToolCall(toolCall, { tools: typed, assistantMessage, context: { messages: a.state.messages, tools: typed } });
  await a.prompt([{ ...result, role: "toolResult", toolCallId: toolCall.id, toolName: toolCall.name, isError, timestamp: 1 }]);
} });
await scene("parked, but a queued message goes on", { replies: [one(), am("going on")], tools: t(), hooks: park, drive: async (a) => { a.followUp(user("and?")); await a.prompt("hi"); } });
await scene("parked, then a hook throws", { replies: [one()], tools: t(), hooks: (host) => ({ ...park(host), finishTurn: () => { throw new Error("hook"); } }) });
await scene("parked, then cancelled", { replies: [one()], tools: t(), hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => (host.push(ask(toolCall.id)), { block: true, reason: "Waiting", terminate: true }), finishTurn: () => host.agent.abort() }), drive: async (a, host) => { host.agent = a; await a.prompt("hi"); } });
await scene("one call parked beside one that ran", { replies: [am([C("t", { x: 1 }, { id: "c1" }), C("u", {}, { id: "c2" })], USE)], tools: [...t(), tool("u", async () => ok("u ran", { terminate: true }))], hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => (toolCall.id === "c1" ? park(host).beforeToolCall({ toolCall }) : undefined) }) });
const both = (host) => ({ beforeToolCall: async ({ toolCall }) => (toolCall.id === "c1" ? park(host).beforeToolCall({ toolCall }) : undefined) });
const two = () => am([C("t", { x: 1 }, { id: "c1" }), C("u", {}, { id: "c2" })], USE);
const pair = () => [...t(), tool("u", async () => ok("u ran"))];
await scene("one call parked, the other keeps the run going", { replies: [two(), am("going on")], tools: pair(), hooks: both });
await scene("one call parked, the other keeps the run going, then a hook throws", { replies: [two()], tools: pair(), hooks: (host) => ({ ...both(host), finishTurn: () => { throw new Error("hook"); } }) });
await scene("a reply that never streamed", { script: [{ type: "done", reason: "stop", message: reply("whole") }] });
await scene("a reply that never streamed, then a hook throws", { script: [{ type: "done", reason: "stop", message: reply("whole") }], hooks: () => ({ finishTurn: () => { throw new Error("hook"); } }) });
await scene("an injected message, then a host callback throws", { replies: [am("x")], hooks: () => ({ convertToLlm: () => { throw new Error("host bug"); } }), drive: (a) => a.prompt([user("hi"), { ...am("injected"), usage, timestamp: 1 }]) });
await scene("the final text differs from what streamed", { script: [
  { type: "start", partial: reply([]) },
  { type: "text_start", contentIndex: 0, partial: reply([T("")]) },
  { type: "text_delta", contentIndex: 0, delta: "draft", partial: reply([T("draft")]) },
  { type: "text_end", contentIndex: 0, content: "draft", partial: reply([T("draft")]) },
  { type: "done", reason: "stop", message: reply([T("final")]) },
] });
await scene("the same id twice, the same text, different structured results", { replies: [am([C("t", { x: 1 }, { id: "c" }), C("t", { x: 2 }, { id: "c" })], USE), am("ok")], tools: t(async (_i, p) => ({ ...ok("done"), structuredContent: { x: p.x } })), hooks: () => ({ afterToolCall: async ({ args }) => void (await sleep(args.x === 1 ? 20 : 1)) }) });
await scene("asked, approved while the hook waits", { replies: [one(), am("ok")], tools: t(), hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => { host.push(ask(toolCall.id)); await sleep(2); } }) });
await scene("asked, approved, ran, and ended the run", { replies: [one()], tools: t(async () => ok("sent", { terminate: true })), hooks: (host) => ({ beforeToolCall: async ({ toolCall }) => { host.push(ask(toolCall.id)); await sleep(2); } }) });
await scene("parked without an ask", { replies: [one()], tools: t(), hooks: () => ({ beforeToolCall: async () => ({ block: true, reason: "stop", terminate: true }) }) });
await scene("cancelled mid-text", { replies: [am("one two three four five six seven")], provider: { tokensPerSecond: 50 }, drive: async (a) => { const p = a.prompt("hi"); await sleep(120); a.abort(); await p; } });
await scene("cancelled, but the tool ignores it and ends the run", { replies: [one()], tools: t(async () => (await sleep(20), ok("x", { terminate: true }))), drive: async (a) => { const p = a.prompt("hi"); await sleep(5); a.abort(); await p; } });
await scene("cancelled after the answer was finished", { replies: [am("done")], drive: async (a) => { a.subscribe((e) => { if (e.type === "turn_end") a.abort(); }); await a.prompt("hi"); } });
await scene("provider error", { replies: [am("partial", { stopReason: "error", errorMessage: "529" })] });
await scene("rejected before any stream event", { replies: [] });
await scene("a hook throws after a streamed failure", { replies: [am("p", { stopReason: "error", errorMessage: "529" })], hooks: () => ({ finishTurn: () => { throw new Error("hook"); } }) });
await scene("a hook throws after a rejected request", { replies: [], hooks: () => ({ finishTurn: () => { throw new Error("hook"); } }) });
await scene("a host callback throws", { replies: [am("x")], hooks: () => ({ convertToLlm: () => { throw new Error("host bug"); } }) });
await scene("a host callback throws between turns", { replies: [one(), am("x")], tools: t(), hooks: () => ({ prepareNextTurn: () => { throw new Error("host bug"); } }) });
await scene("steering during a tool", { replies: [one(), am("left")], tools: t(async () => (await sleep(10), ok("ran"))), drive: async (a) => { const p = a.prompt("hi"); await sleep(3); a.steer(user("go left")); await p; } });
await scene("a follow-up", { replies: [am("first"), am("second")], drive: async (a) => { a.followUp(user("and then")); await a.prompt("hi"); } });
await scene("cut off by length, with a tool call", { replies: [am([C("t", { x: 1 }, { id: "c1" })], { stopReason: "length" }), am("again")], tools: t() });
await scene("cut off by length", { replies: [am("cut", { stopReason: "length" })] });
await scene("deferred", { replies: [am("later")], stream: { deferred: true } });
await scene("unknown tool", { replies: [one("nope"), am("sorry")] });
await scene("custom and injected messages", { replies: [am("a")], hooks: () => ({ convertToLlm: (ms) => ms.filter((m) => m.role !== "note") }), drive: (a) => a.prompt([{ role: "note", text: "x", timestamp: 1 }, { ...am("injected"), usage: { input: 900, output: 90, cacheRead: 0, cacheWrite: 0, totalTokens: 990, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 9 } }, timestamp: 1 }, user("hi")]) });
const own = (title) => ({ role: "artifact", title, url: "https://example.com/plan", draft: "for nobody", timestamp: 1 });
await scene("messages of the app's own type at three places", { replies: [one(), am("first"), am("second")], tools: t(async () => (await sleep(10), ok("ran"))), drive: async (a) => { a.followUp(own("a follow-up")); const p = a.prompt([own("in the prompt"), user("hi")]); await sleep(3); a.steer(own("steered")); await p; } });
await scene("the same id in two turns", { replies: [one(), one(), am("ok")], tools: t() });
await scene("the same id twice in one message, the second ends first", { replies: [am([C("t", { x: 1 }, { id: "c" }), C("t", { x: 2 }, { id: "c" })], USE), am("ok")], tools: t(async (_i, p) => (await sleep(p.x === 1 ? 20 : 1), ok(`x=${p.x}`, { structuredContent: { x: p.x } }))) });
await scene("tools changed", { replies: [am("a")], drive: (a) => { a.state.tools = t(); return a.prompt("hi"); } });
await scene("an earlier listener throws at agent_start", { replies: [am("a")], before: [thrower("agent_start")] });
await scene("an earlier listener throws at agent_end", { replies: [am("a")], before: [thrower("agent_end")] });
await scene("a later listener throws at agent_end", { replies: [am("a")], after: [thrower("agent_end")] });
await scene("a later listener throws mid-text", { replies: [am("one two three four")], after: [thrower("message_update")] });
await scene("tool events after agent_end", { replies: [am([C("slow", {}, { id: "s" }), C("fast", {}, { id: "f" })], USE), am("b")], tools: [tool("fast", async () => ok("f")), tool("slow", async (_i, _p, _s, update) => { await sleep(40); update(ok("half")); await sleep(5); return ok("s"); })], before: [thrower("tool_execution_end", "f")], after: [async (e) => { if (e.type === "agent_end") await sleep(120); }] });

process.stdout.write(`{"pi":"${version}","scenes":[\n${scenes.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`);
