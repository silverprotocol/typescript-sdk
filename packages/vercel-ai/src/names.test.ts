// The names of members as a client gets them. What core does with a name is tested in core.
import { expect, it, vi } from "vitest";
import { createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicNames: (_: object, of?: { failure?: boolean }) => (name: string) => (name === "host1" ? (of?.failure ? "host1#failed" : "host1#read") : name) }));

const HOSTS = { host1: { up: true }, host2: [{ host1: 3 }] };
const READ = { "host1#read": { up: true }, host2: [{ "host1#read": 3 }] };
const FAILED = JSON.stringify(READ).replaceAll("#read", "#failed");
const FAILED_ONE = '"host1#failed":{"up":true}';
const call = { toolCallId: "c", toolName: "t", input: {} };
const run = (...parts: object[]) => {
  const n = createVercelNormalizer({ carryOriginal: true });
  return [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts].flatMap((p) => n.push(p as { type: string })).concat(n.flush()) as { type: string; [k: string]: unknown }[];
};
const last = (type: string, events: { type: string }[]) => JSON.stringify(events.filter((e) => e.type === type).at(-1));

it("in a provider's own data", () => {
  const events = run({ type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "x" }, { type: "text-end", id: "0", providerMetadata: { p: { hosts: HOSTS } } });
  expect(last("text.end", events)).toContain(JSON.stringify(READ));
});
it("in the failed result of a tool server", () => {
  const mcp = { ...call, dynamic: true, toolMetadata: { clientName: "m" } };
  const events = run({ type: "tool-call", ...mcp }, { type: "tool-result", ...mcp, output: { isError: true, content: [{ type: "text", text: "down" }], structuredContent: HOSTS } });
  expect(last("tool.done", events)).toContain(FAILED);
});
it("in the failed result of a provider's tool and of its program", () => {
  const from = { ...call, providerExecuted: true };
  for (const output of [{ type: "x_error", ...HOSTS }, { return_code: 1, stderr: "down", ...HOSTS }]) {
    expect(last("tool.done", run({ type: "tool-call", ...from }, { type: "tool-result", ...from, output }))).toContain(FAILED_ONE);
  }
});
it("what a tool of the app returned keeps its names", () => {
  const events = run({ type: "tool-call", ...call }, { type: "tool-result", ...call, output: HOSTS });
  const done = last("tool.done", events)!;
  expect(done).toContain("host1");
  expect(done).not.toContain("host1#");
});
