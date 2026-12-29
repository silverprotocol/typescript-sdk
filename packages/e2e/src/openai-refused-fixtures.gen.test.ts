/**
 * Engine fixtures of a refused shell call and a refused patch call: the REAL @openai/agents `run()`,
 * streamed over a scripted model, with no key, no network and tracing off. Invoke 1 pauses at the
 * approval; invoke 2 goes on from the saved text of the run, with the call refused and no text of the
 * app's own. The run items are agents-core's; the model's raw events are the script's.
 *
 * Two SDK versions, each in a folder of its name: the lowest one that the package supports and the pin.
 *
 * Regenerate (never part of the gate), from packages/e2e:
 *   GEN_OPENAI_REFUSED=1 npx vitest run --config ../../vitest.config.ts src/openai-refused-fixtures.gen.test.ts
 * For another version, install it somewhere and name its entry file:
 *   GEN_OPENAI_SDK=<folder>/node_modules/@openai/agents/dist/index.mjs GEN_OPENAI_REFUSED=1 npx vitest run …
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { Agent } from "@openai/agents";
import type { JsonValue } from "@silverprotocol/core";

const DIR = join(import.meta.dirname, "..", "fixtures", "openai-refused");
type Obj = { [k: string]: unknown };
const usage = { requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/** One scripted response for each call: the raw Responses events, then the SDK's own form of the items. */
function scripted(...replies: { id: string; wire: Obj; item: Obj }[]) {
  let i = 0;
  return {
    getResponse: () => Promise.reject(new Error("stream only")),
    async *getStreamedResponse() {
      const { id, wire, item } = replies[i++]!;
      const model = (event: Obj) => ({ type: "model", event });
      yield { type: "response_started" };
      yield model({ type: "response.created", response: { id, model: "scripted" } });
      yield model({ type: "response.output_item.added", item: wire, output_index: 0 });
      yield model({ type: "response.output_item.done", item: wire, output_index: 0 });
      yield model({ type: "response.completed", response: { id, status: "completed", output: [wire], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
      yield { type: "response_done", response: { id, usage, output: [item] } };
    },
  };
}

describe.runIf(process.env["GEN_OPENAI_REFUSED"] === "1")("refused shell and patch calls (real @openai/agents, scripted model)", () => {
  it("writes both invokes of each", async () => {
    const entry = process.env["GEN_OPENAI_SDK"] ?? createRequire(import.meta.url).resolve("@openai/agents");
    const sdk = (await import(pathToFileURL(entry).href)) as typeof import("@openai/agents");
    const { version } = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8")) as { version: string };
    sdk.setTracingDisabled(true);
    const never = () => Promise.reject(new Error("a refused call must not run"));
    const done = { id: "resp_2", wire: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "All right.", annotations: [] }] }, item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "All right." }] } };
    const cases = {
      shell: {
        tool: sdk.shellTool({ shell: { run: never }, needsApproval: true }),
        reply: { id: "resp_1", wire: { type: "shell_call", id: "sh_1", call_id: "call_1", status: "completed", action: { commands: ["ls"] } }, item: { type: "shell_call", id: "sh_1", callId: "call_1", status: "completed", action: { commands: ["ls"] } } },
      },
      patch: {
        tool: sdk.applyPatchTool({ editor: { createFile: never, updateFile: never, deleteFile: never }, needsApproval: true }),
        reply: { id: "resp_1", wire: { type: "apply_patch_call", id: "ap_1", call_id: "call_1", status: "completed", operation: { type: "delete_file", path: "a.txt" } }, item: { type: "apply_patch_call", id: "ap_1", callId: "call_1", status: "completed", operation: { type: "delete_file", path: "a.txt" } } },
      },
    };
    mkdirSync(join(DIR, version), { recursive: true });
    for (const [name, { tool, reply }] of Object.entries(cases)) {
      const agent = new sdk.Agent({ name: "A", model: scripted(reply, done) as never, tools: [tool] }) as Agent;
      const drain = async (input: unknown, invoke: number) => {
        const stream = await sdk.run(agent, input as string, { stream: true });
        const natives: JsonValue[] = [];
        for await (const event of stream) natives.push(JSON.parse(JSON.stringify(event)) as JsonValue);
        await stream.completed;
        writeFileSync(join(DIR, version, `${name}.invoke${invoke}.native.json`), JSON.stringify(natives, null, 2) + "\n");
        return stream;
      };
      const first = await drain("hi", 1);
      const state = await sdk.RunState.fromString(agent, first.state.toString());
      expect(state.getInterruptions()).toHaveLength(1);
      state.reject(state.getInterruptions()[0]!);
      await drain(state, 2);
    }
  });
});
