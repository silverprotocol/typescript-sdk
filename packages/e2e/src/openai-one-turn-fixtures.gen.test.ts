/**
 * Engine fixtures of how a run ends: the REAL @openai/agents `run()`, streamed against a scripted
 * Responses API on this machine. No key, no provider, tracing off. The API's events are the script's;
 * everything the SDK adds, leaves out, throws or asks for again is the SDK's own.
 *
 * Each kind of run has one file with what the SDK's stream gave, in a folder of the SDK's version.
 * runs.sidecar.json beside them says for each kind how the run ended: it returned (with which final output) or threw (what),
 * and how many replies it asked for.
 *
 * Regenerate (never part of the gate), from packages/e2e:
 *   GEN_OPENAI_ONE_TURN=1 npx vitest run --config ../../vitest.config.ts src/openai-one-turn-fixtures.gen.test.ts
 * For another version, install it somewhere and name its entry file:
 *   GEN_OPENAI_SDK=<folder>/node_modules/@openai/agents/dist/index.mjs GEN_OPENAI_ONE_TURN=1 npx vitest run …
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const DIR = join(import.meta.dirname, "..", "fixtures", "openai-one-turn");
type Item = { type: string; id: string; [k: string]: unknown };
type Sdk = typeof import("@openai/agents");
type Options = { [k: string]: unknown };
/** One kind of run: the API's replies in order, the agent's and the run's options, and a message that comes in while it runs. */
type Kind = { replies: Item[][]; agent?: Options; run?: Options; comesIn?: string; helper?: boolean; computer?: boolean; program?: boolean; approval?: boolean };

/** The events of the Responses API for one reply. */
function events(id: string, output: Item[]): { type: string; [k: string]: unknown }[] {
  const base = { id, object: "response", created_at: 1, model: "scripted", parallel_tool_calls: true, tools: [], tool_choice: "auto" };
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
  const of = (item: Item, output_index: number) => {
    const text = Array.isArray(item["content"]) ? (item["content"] as { type: string; text?: string }[]).find((part) => part.type === "output_text")?.text : undefined;
    return [
      { type: "response.output_item.added", output_index, item: item.type === "function_call" ? { ...item, arguments: "" } : item.type === "message" ? { ...item, content: [] } : item },
      ...(item.type === "function_call" ? [{ type: "response.function_call_arguments.done", output_index, item_id: item.id, arguments: item["arguments"] }] : []),
      ...(text !== undefined ? [{ type: "response.output_text.delta", output_index, content_index: 0, item_id: item.id, delta: text }] : []),
      { type: "response.output_item.done", output_index, item },
    ];
  };
  return [{ type: "response.created", response: { ...base, status: "in_progress", output: [] } }, ...output.flatMap(of), { type: "response.completed", response: { ...base, status: "completed", output, usage } }].map((event, sequence_number) => ({ ...event, sequence_number }));
}

let ids = 0;
const message = (text: string, more: object = {}): Item => ({ type: "message", id: `msg_${++ids}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }], ...more });
const refusal = (): Item => message("", { content: [{ type: "refusal", refusal: "I can't." }] });
const call = (id: string, name = "look"): Item => ({ type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "{}", status: "completed" });
const search = (): Item => ({ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } });
const commentary = (text = "Let me look."): Item => message(text, { phase: "commentary" });

const NUMBER = '{"n":1}';
const structured = { outputType: z.object({ n: z.number() }) };
const trips = (ms: number) => ({ name: "g", execute: async () => (await new Promise((done) => setTimeout(done, ms)), { tripwireTriggered: true, outputInfo: {} }) });

/** The ways in which a run ends. */
const RUNS = (): Record<string, Kind> => ({
  "text": { replies: [[message("Hi.")]] },
  "tool-then-text": { replies: [[call("1")], [message("Hi.")]] },
  "text-and-tool-then-text": { replies: [[message("Let me look."), call("1")], [message("Hi.")]] },
  "hosted-search-and-text": { replies: [[search(), message("Hi.")]] },
  "tool-ends-the-run": { replies: [[call("1")]], agent: { toolUseBehavior: "stop_on_first_tool" } },
  "text-beside-a-tool-that-ends-the-run": { replies: [[message("Let me look."), call("1")]], agent: { toolUseBehavior: "stop_on_first_tool" } },
  "step-limit": { replies: [[call("1")], [call("2")]], run: { maxTurns: 2 } },
  "step-limit-handler": { replies: [[call("1")], [call("2")]], run: { maxTurns: 2, errorHandlers: { maxTurns: () => ({ finalOutput: "I stopped here." }) } } },
  "step-limit-handler-not-in-history": { replies: [[call("1")]], run: { maxTurns: 1, errorHandlers: { maxTurns: () => ({ finalOutput: "I stopped here.", includeInHistory: false }) } } },
  "output-guardrail": { replies: [[message("Hi.")]], agent: { outputGuardrails: [trips(0)] } },
  "input-guardrail-late": { replies: [[message("Hi.")]], agent: { inputGuardrails: [trips(300)] } },
  "structured-answer": { replies: [[message(NUMBER)]], agent: structured },
  "structured-commentary-then-another-reply": { replies: [[commentary()], [message(NUMBER, { phase: "final_answer" })]], agent: structured },
  "structured-empty-then-another-reply": { replies: [[message("")], [message(NUMBER)]], agent: structured },
  "structured-wrong-form": { replies: [[message("no json")]], agent: structured },
  "structured-wrong-form-handler": { replies: [[message("no json")]], agent: structured, run: { errorHandlers: { invalidFinalOutput: () => ({ finalOutput: { n: 7 } }) } } },
  "commentary-alone": { replies: [[commentary()], [message("Hi.")]] },
  "empty-alone": { replies: [[message("")], [message("Hi.")]] },
  "refusal": { replies: [[refusal()]] },
  "refusal-handler": { replies: [[refusal()]], run: { errorHandlers: { modelRefusal: () => ({ finalOutput: "I can't help with that." }) } } },
  "no-message-then-text": { replies: [[{ type: "reasoning", id: "rs_1", summary: [] }], [message("Hi.")]] },
  "handoff-then-text": { replies: [[call("1", "transfer_to_helper")], [message("Hi.")]], helper: true },
  "message-during-the-last-reply": { replies: [[message("One.")], [message("Two.")]], comesIn: "Also this." },
});

/** Replies that hold more than one thing, and ask for no work. The last reply is there if the SDK asks again. */
const REPLIES = (answer: string): Record<string, Item[]> => ({
  "answer-then-commentary": [message(answer), commentary()],
  "answer-then-empty": [message(answer), message("")],
  "commentary-then-answer": [commentary(), message(answer, { phase: "final_answer" })],
  "empty-then-answer": [message(""), message(answer)],
  "answer-and-refusal-in-one": [message("", { content: [{ type: "output_text", text: answer, annotations: [] }, { type: "refusal", refusal: "I can't." }] })],
  "refusal-then-answer": [refusal(), message(answer)],
  "answer-then-refusal": [message(answer), refusal()],
  "spaces": [message("  ")],
  "answer-then-compaction": [message(answer), { type: "compaction", id: "cmp_1", encrypted_content: "scripted" }],
  "answer-then-reasoning": [message(answer), { type: "reasoning", id: "rs_1", summary: [] }],
});

/** Calls that the server runs, calls that end or stop a run, and messages that no reply of the model holds. */
const CALLS = (): Record<string, Kind> => ({
  "tool-in-a-list-ends-the-run": { replies: [[call("1")], [message("Hi.")]], agent: { toolUseBehavior: { stopAtToolNames: ["look"] } } },
  // The SDK writes a message of its own after a refused action, and the limit's handler another one.
  "refused-computer-call-then-step-limit-handler": {
    replies: [[{ type: "computer_call", id: "cu_1", call_id: "call_cu_1", status: "completed", action: { type: "wait" }, pending_safety_checks: [{ id: "sc_1", code: "malicious_instructions", message: "Check this." }] }]],
    computer: true,
    run: { maxTurns: 1, errorHandlers: { maxTurns: () => ({ finalOutput: "I stopped here." }) } },
  },
  "message-without-an-id": { replies: [[message("Hi.", { id: undefined })]] },
  "server-tool-search-alone": { replies: [[{ type: "tool_search_call", id: "tsc_1", call_id: "call_ts", execution: "server", status: "completed", arguments: { query: "look" } }, { type: "tool_search_output", id: "tso_1", call_id: "call_ts", execution: "server", status: "completed", tools: [] }], [message("Hi.")]] },
  "server-program-alone": { replies: [[{ type: "program", id: "pr_1", call_id: "call_pr", code: "1 + 1", fingerprint: "f" }, { type: "program_output", id: "pro_1", call_id: "call_pr", result: "2", status: "completed" }], [message("Hi.")]], program: true },
  "hosted-search-alone": { replies: [[search()], [message("Hi.")]] },
  "server-tool-search-and-text": { replies: [[{ type: "tool_search_call", id: "tsc_1", call_id: "call_ts", execution: "server", status: "completed", arguments: { query: "look" } }, { type: "tool_search_output", id: "tso_1", call_id: "call_ts", execution: "server", status: "completed", tools: [] }, message("Hi.")], [message("Again.")]] },
  "server-program-and-text": { replies: [[{ type: "program", id: "pr_1", call_id: "call_pr", code: "1 + 1", fingerprint: "f" }, { type: "program_output", id: "pro_1", call_id: "call_pr", result: "2", status: "completed" }, message("Hi.")], [message("Again.")]], program: true },
  "approval-waits": { replies: [[call("1")]], approval: true },
});

describe.runIf(process.env["GEN_OPENAI_ONE_TURN"] === "1")("how a run ends (real @openai/agents, scripted API)", () => {
  it("writes each kind of run", async () => {
    const entry = process.env["GEN_OPENAI_SDK"] ?? createRequire(import.meta.url).resolve("@openai/agents");
    const sdk = (await import(pathToFileURL(entry).href)) as Sdk;
    const { version } = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8")) as { version: string };
    sdk.setTracingDisabled(true);
    mkdirSync(join(DIR, version), { recursive: true });

    let replies: Item[][] = [];
    let asked = 0;
    const server = createServer((_, res) => {
      const output = replies[asked++] ?? [message("The script has no more replies.")];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events(`resp_${asked}`, output).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    const modelProvider = new sdk.OpenAIProvider({ apiKey: "scripted", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, useResponses: true });

    const kinds: Record<string, Kind> = RUNS();
    for (const [form, answer, agent] of [["plain", "Hi.", {}], ["structured", NUMBER, structured]] as const) {
      for (const [name, reply] of Object.entries(REPLIES(answer))) kinds[`${form}-${name}`] = { replies: [reply, [message(answer)]], agent };
    }
    Object.assign(kinds, CALLS());
    const summary: Record<string, object> = {};
    for (const [name, kind] of Object.entries(kinds)) {
      replies = kind.replies;
      asked = 0;
      const look = sdk.tool({ name: "look", description: "Looks.", parameters: z.object({}), needsApproval: kind.approval === true, execute: () => Promise.resolve("R") });
      const done = () => Promise.resolve();
      const computer = { environment: "browser", dimensions: [10, 10], screenshot: () => Promise.resolve("iVBORw0KGgo="), click: done, doubleClick: done, scroll: done, type: done, wait: done, move: done, keypress: done, drag: done };
      const agent = new sdk.Agent({ name: "main", model: "scripted", tools: kind.computer === true ? [sdk.computerTool({ computer: computer as never, onSafetyCheck: () => Promise.resolve(false) })] : kind.program === true ? [sdk.programmaticToolCallingTool(), sdk.tool({ name: "look", description: "Looks.", parameters: z.object({}), allowedCallers: ["programmatic"], execute: () => Promise.resolve("R") })] : [look], ...(kind.helper === true ? { handoffs: [new sdk.Agent({ name: "helper", model: "scripted" })] } : {}), ...kind.agent });
      const natives: unknown[] = [];
      let end: object;
      try {
        const stream = await new sdk.Runner({ modelProvider, tracingDisabled: true }).run(agent, "Hello", { stream: true, ...kind.run });
        let waits = kind.comesIn;
        for await (const event of stream) {
          natives.push(JSON.parse(JSON.stringify(event)));
          if (waits !== undefined && JSON.stringify(event).includes('"response.created"')) {
            (stream.state as unknown as { addInput: (input: object[]) => void }).addInput([{ role: "user", content: waits }]);
            waits = undefined;
          }
        }
        await stream.completed;
        end = { returned: true, finalOutput: stream.finalOutput ?? null, ...(stream.interruptions.length > 0 ? { waitsFor: stream.interruptions.length } : {}) };
      } catch (error) {
        end = { returned: false, threw: (error as Error).constructor.name };
      }
      summary[name] = { ...end, replies: asked };
      writeFileSync(join(DIR, version, `${name}.native.json`), JSON.stringify(natives, null, 1) + "\n");
    }
    writeFileSync(join(DIR, version, "runs.sidecar.json"), JSON.stringify(summary, null, 2) + "\n");
    await new Promise((closed) => server.close(closed));
    expect(Object.keys(summary)).toHaveLength(52);
  }, 120_000);
});
