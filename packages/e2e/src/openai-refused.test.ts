/**
 * What a client learns about a call that the user refused, with the real Agents SDK and a scripted
 * model. Two signs have to agree: the SDK gives no mark that the call ran, and its text is
 * exactly the SDK's. Each row that has only one of them stays what it was.
 */
import { describe, expect, it } from "vitest";
import { Agent, applyPatchTool, run, setTracingDisabled, shellTool, tool, type RunStreamEvent } from "@openai/agents";
import type { AgEvent } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_DENIED } from "@silverprotocol/openai-agents";
import { z } from "zod";

setTracingDisabled(true);

const SENTENCE = "Tool execution was not approved.";
type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;

/** A model that gives one reply with `item`, then a text. */
function model(item: Item): Model {
  const replies: Item[][] = [[item], [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] }]];
  let count = 0;
  const next = () => ({ id: `r${++count}`, output: replies.shift() ?? [], usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} } });
  return {
    getResponse: () => Promise.reject(new Error("not streamed")),
    async *getStreamedResponse() {
      const response = next();
      yield { type: "response_started" };
      yield { type: "response_done", response };
    },
  } as unknown as Model;
}

const func = (execute: () => Promise<string>, needsApproval = true) => tool({ name: "look_up", description: "d", parameters: z.object({ city: z.string() }), needsApproval, execute });
const editor = { createFile: () => Promise.resolve({}), updateFile: () => Promise.resolve({}), deleteFile: () => Promise.resolve({}) };
const shell = shellTool({ needsApproval: true, shell: { run: () => Promise.resolve({ output: [{ stdout: "fine", stderr: "", outcome: { type: "exit", exitCode: 0 } }] }) } });
const patch = applyPatchTool({ needsApproval: true, editor });
const call = (args = '{"city":"Oslo"}'): Item => ({ type: "function_call", id: "fc1", callId: "c1", name: "look_up", arguments: args, status: "completed" });
const shellCall: Item = { type: "shell_call", id: "sh1", callId: "c1", status: "completed", action: { commands: ["ls"] } };
const patchCall: Item = { type: "apply_patch_call", id: "ap1", callId: "c1", status: "completed", operation: { type: "delete_file", path: "a" } };

type Answer = "yes" | "no" | { message: string } | undefined;
/** Runs one call, gives the answer, and returns the call's result: the SDK's own, and ours. */
async function result(tools: Agent["tools"], item: Item, answer: Answer): Promise<{ mark: unknown; done: AgEvent | undefined }> {
  const agent = new Agent({ name: "A", model: model(item), tools });
  const drive = async (input: Parameters<typeof run>[1]) => {
    const stream = await run(agent, input as string, { stream: true });
    const natives: RunStreamEvent[] = [];
    for await (const event of stream) natives.push(event);
    await stream.completed;
    return { stream, natives };
  };
  let { stream, natives } = await drive("x");
  const [open] = stream.interruptions;
  if (answer !== undefined) {
    if (open === undefined) throw new Error("nothing to answer");
    if (answer === "yes") stream.state.approve(open);
    else stream.state.reject(open, answer === "no" ? undefined : answer);
    ({ stream, natives } = await drive(stream.state as never));
  }
  expect(stream.interruptions).toEqual([]);
  const native = natives.find((e) => e.type === "run_item_stream_event" && e.name === "tool_output");
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const events = [...natives.flatMap((e) => n.push(e as never)), ...n.flush()];
  return { mark: native === undefined ? "no result" : Reflect.get(Reflect.get(native, "item") as object, "executionStatus"), done: events.find((e) => e.type === "tool.done") };
}
const text = (said: string) => [{ type: "text", text: said }];

describe("a call that the user refused", () => {
  it.each([
    ["a function", [func(() => Promise.resolve("R"))], call()],
    ["a shell call", [shell], shellCall],
    ["a patch", [patch], patchCall],
  ] as [string, Agent["tools"], Item][])("%s: denied, with the SDK's sentence", async (_, tools, item) => {
    const { mark, done } = await result(tools, item, "no");
    expect(mark).toBeUndefined();
    expect(done).toMatchObject({ outcome: "denied", content: text(SENTENCE) });
    // A denied close carries none of these.
    for (const member of ["isError", "errorText", "errorCode"]) expect(done).not.toHaveProperty(member);
  });

  it.each([
    ["a function", [func(() => Promise.resolve("R"))], call(), "ok"],
    ["a shell call", [shell], shellCall, "error"],
    ["a patch", [patch], patchCall, "error"],
  ] as [string, Agent["tools"], Item, string][])("%s, refused with the app's own text: it can't be told from other calls that did not run", async (_, tools, item, outcome) => {
    const { mark, done } = await result(tools, item, { message: "Please ask me first" });
    expect(mark).toBeUndefined();
    expect(done).toMatchObject({ outcome, content: text("Please ask me first") });
  });
});

describe("a text that is nearly the SDK's sentence", () => {
  const NEAR = [SENTENCE.slice(0, -1), `${SENTENCE} Ask again.`, ` ${SENTENCE}`, `${SENTENCE}\n`, SENTENCE.toUpperCase()];
  it.each([
    ["a function", [func(() => Promise.resolve("R"))], call(), "ok"],
    ["a shell call", [shell], shellCall, "error"],
    ["a patch", [patch], patchCall, "error"],
  ] as [string, Agent["tools"], Item, string][])("%s keeps its outcome", async (_, tools, item, outcome) => {
    for (const message of NEAR) expect((await result(tools, item, { message })).done, JSON.stringify(message)).toMatchObject({ outcome, content: text(message) });
  });

  it("a command that ran, printed the sentence and ended well stays ok, also without the SDK's mark", () => {
    for (const mark of [{}, { executionStatus: "executed" }]) {
      for (const [stdout, stderr, exitCode] of [["", SENTENCE, 0], [SENTENCE, "", 0]] as const) {
        const n = createOpenaiNormalizer({ invokeId: "i" });
        const output = [{ stdout, stderr, outcome: { type: "exit", exitCode } }];
        expect(n.push({ type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "shell_call_output", callId: "c1", output }, ...mark } }).find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok" });
      }
    }
  });
});

describe("what the rule does not reach", () => {
  it.each([["completed", "denied"], ["incomplete", "error"], ["in_progress", "ok"]])("a function's result with the SDK's sentence and the status %s: %s", (status, outcome) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const events = n.push({ type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", name: "t", status, output: { type: "text", text: SENTENCE } } } });
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome });
  });

  it("the result of a handoff: it says that the other agent took over, whatever its text", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const rawCall = { type: "function_call", callId: "h1", name: "transfer_to_b", arguments: "{}" };
    const events = [
      { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "r1" } } } },
      { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.output_item.added", item: { type: "function_call", id: "fc_h1", call_id: "h1", name: "transfer_to_b", arguments: "" } } } },
      { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.completed", response: { id: "r1", status: "completed", output: [] } } } },
      { type: "run_item_stream_event", name: "handoff_requested", item: { rawItem: rawCall } },
      { type: "run_item_stream_event", name: "handoff_occurred", item: { rawItem: { type: "function_call_result", callId: "h1", name: "transfer_to_b", status: "completed", output: SENTENCE }, targetAgent: { name: "B" } } },
    ].flatMap((e) => n.push(e as never));
    expect(events.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "h1", outcome: "ok" }]);
  });

  it("a call that the app's own guardrail refused in other words, until the app reports it", async () => {
    for (const reported of [false, true]) {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const events: AgEvent[] = [];
      const inputGuardrails = [{ type: "tool_input" as const, name: "rule", run: ({ toolCall }: { toolCall: { callId: string } }) => {
        if (reported) events.push(...n.push({ type: OPENAI_HOST_DENIED, toolCallId: toolCall.callId }));
        return Promise.resolve({ behavior: { type: "rejectContent" as const, message: "Blocked by a rule." } });
      } }];
      let ran = false;
      const guarded = tool({ name: "look_up", description: "d", parameters: z.object({ city: z.string() }), inputGuardrails, execute: () => ((ran = true), Promise.resolve("R")) });
      const stream = await run(new Agent({ name: "A", model: model(call()), tools: [guarded] }), "x", { stream: true });
      for await (const e of stream) events.push(...n.push(e as never));
      await stream.completed;
      expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: reported ? "denied" : "ok", content: text("Blocked by a rule.") });
      expect(ran).toBe(false);
    }
  });

  it("a report about a call that ran changes nothing", async () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const events: AgEvent[] = [...n.push({ type: OPENAI_HOST_DENIED, toolCallId: "c1" })];
    const stream = await run(new Agent({ name: "A", model: model(call()), tools: [func(() => Promise.resolve("R"), false)] }), "x", { stream: true });
    for await (const e of stream) events.push(...n.push(e as never));
    await stream.completed;
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", content: text("R") });
  });
});

describe("only one of the two signs is not enough", () => {
  it("the sentence alone: a tool that ran and returned it", async () => {
    for (const [needsApproval, answer] of [[true, "yes"], [false, undefined]] as const) {
      const { mark, done } = await result([func(() => Promise.resolve(SENTENCE), needsApproval)], call(), answer);
      expect(mark).toBe("executed");
      expect(done).toMatchObject({ outcome: "ok", content: text(SENTENCE) });
    }
  });

  it("no mark alone: arguments that can't be read", async () => {
    const { mark, done } = await result([func(() => Promise.resolve("R"), false)], call("{"), undefined);
    expect(mark).toBeUndefined();
    expect(done).toMatchObject({ outcome: "ok" });
  });

  it("neither: an approved call, and a tool that throws", async () => {
    expect(await result([func(() => Promise.resolve("R"))], call(), "yes")).toMatchObject({ mark: "executed", done: { outcome: "ok", content: text("R") } });
    expect(await result([func(() => Promise.reject(new Error("E")))], call(), "yes")).toMatchObject({ mark: "executed", done: { outcome: "ok" } });
    expect((await result([shell], shellCall, "yes")).done).toMatchObject({ outcome: "ok" });
    expect((await result([patch], patchCall, "yes")).done).toMatchObject({ outcome: "ok" });
  });
});
