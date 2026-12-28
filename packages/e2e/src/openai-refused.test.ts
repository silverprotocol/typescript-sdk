/**
 * What the README says about a call that the user refused, with the real Agents SDK and a scripted
 * model: this version marks none of them, and two look exactly like an approved call.
 */
import { describe, expect, it } from "vitest";
import { Agent, applyPatchTool, computerTool, hostedMcpTool, run, setTracingDisabled, shellTool, tool, type RunStreamEvent } from "@openai/agents";
import type { AgEvent } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { z } from "zod";

setTracingDisabled(true);

const SENTENCE = "Tool execution was not approved.";
type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;

/** A model that gives one reply with `item`, then a text. */
function model(item: Item): Model {
  const replies: Item[][] = [[item], [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] }]];
  let count = 0;
  return {
    getResponse: () => Promise.reject(new Error("not streamed")),
    async *getStreamedResponse() {
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${++count}`, output: replies.shift() ?? [], usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} } } };
    },
  } as unknown as Model;
}

const nothing = () => Promise.resolve();
const done = () => Promise.resolve({});
const computer = { environment: "browser", dimensions: [1, 1], screenshot: () => Promise.resolve("AAAA"), click: nothing, doubleClick: nothing, scroll: nothing, type: nothing, wait: nothing, move: nothing, keypress: nothing, drag: nothing };
const TOOLS = {
  function: tool({ name: "look_up", description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve("R") }),
  shell: shellTool({ needsApproval: true, shell: { run: () => Promise.resolve({ output: [{ stdout: "fine", stderr: "", outcome: { type: "exit", exitCode: 0 } }] }) } }),
  patch: applyPatchTool({ needsApproval: true, editor: { createFile: done, updateFile: done, deleteFile: done } }),
  computer: computerTool({ needsApproval: true, computer: computer as never }),
  hosted: hostedMcpTool({ serverLabel: "s", serverUrl: "https://s.example", requireApproval: "always" }),
};
const CALLS: { [K in keyof typeof TOOLS]: Item } = {
  function: { type: "function_call", id: "fc1", callId: "c1", name: "look_up", arguments: "{}", status: "completed" },
  shell: { type: "shell_call", id: "sh1", callId: "c1", status: "completed", action: { commands: ["ls"] } },
  patch: { type: "apply_patch_call", id: "ap1", callId: "c1", status: "completed", operation: { type: "delete_file", path: "a" } },
  computer: { type: "computer_call", id: "cu1", callId: "c1", status: "completed", action: { type: "click", x: 1, y: 1, button: "left" } },
  hosted: { type: "hosted_tool_call", id: "mcpr_1", name: "h", status: "completed", providerData: { type: "mcp_approval_request", id: "mcpr_1", server_label: "s", name: "h", arguments: "{}" } },
};

async function result(kind: keyof typeof TOOLS, answer: "yes" | "no" | { message: string }): Promise<AgEvent> {
  const agent = new Agent({ name: "A", model: model(CALLS[kind]), tools: [TOOLS[kind]] as never });
  const drive = async (input: unknown) => {
    const stream = await run(agent, input as string, { stream: true });
    const natives: RunStreamEvent[] = [];
    for await (const event of stream) natives.push(event);
    await stream.completed;
    return { stream, natives };
  };
  const { stream } = await drive("x");
  const [open, ...others] = stream.interruptions;
  if (open === undefined || others.length > 0) throw new Error("one question was expected");
  if (answer === "yes") stream.state.approve(open);
  else stream.state.reject(open, answer === "no" ? undefined : answer);
  const { natives } = await drive(stream.state);
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const results = [...natives.flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => e.type === "tool.done");
  expect(results).toHaveLength(1);
  return results[0] as AgEvent;
}

describe("a call that the user refused", () => {
  it.each([["function", "ok"], ["shell", "error"], ["patch", "error"]] as const)("%s: %s, and the text says why", async (kind, outcome) => {
    expect(await result(kind, "no")).toMatchObject({ outcome, content: [{ type: "text", text: SENTENCE }] });
    expect(await result(kind, { message: "Please ask me first" })).toMatchObject({ outcome, content: [{ type: "text", text: "Please ask me first" }] });
  });

  it("computer: ok, with a picture and no text", async () => {
    const refused = await result("computer", "no");
    expect(refused).toMatchObject({ outcome: "ok", content: [{ type: "file" }] });
    expect(JSON.stringify(refused)).not.toContain(SENTENCE);
  });

  it("hosted MCP: nothing tells a no from a yes", async () => {
    const refused = await result("hosted", "no");
    expect(refused).toMatchObject({ outcome: "ok", content: [] });
    expect(refused).toEqual(await result("hosted", "yes"));
  });
});
