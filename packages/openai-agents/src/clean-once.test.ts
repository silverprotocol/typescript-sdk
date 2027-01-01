import { describe, expect, it, vi } from "vitest";

const reads: string[] = [];
vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  return { ...core, publicErrorText: (text: string) => (reads.push(text), core.publicErrorText(text)) };
});
const { cleanOnce } = await import("./clean-once.js");
const { createOpenaiNormalizer } = await import("./index.js");

describe("a long text is cleaned once", () => {
  const counting = () => {
    const seen: string[] = [];
    return { seen, clean: cleanOnce((text) => (seen.push(text), text.toUpperCase())) };
  };
  it("and gives the same again; a short one is read each time", () => {
    const { seen, clean } = counting();
    const long = "a".repeat(1_000);
    expect([clean(long), clean(long), clean("b"), clean("b")]).toEqual([long.toUpperCase(), long.toUpperCase(), "B", "B"]);
    expect(seen).toEqual([long, "b", "b"]);
  });
  it("what it keeps has a limit: the oldest goes first, and a text above it isn't kept", () => {
    const { seen, clean } = counting();
    const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(900_000)) as [string, string, string];
    for (const text of [a, b, c, b, c, a]) clean(text);
    expect(seen.map((text) => text[0])).toEqual(["a", "b", "c", "a"]);
    const huge = "d".repeat(2_000_001);
    for (const text of [huge, huge, c]) clean(text);
    expect(seen.map((text) => text[0]).slice(4)).toEqual(["d", "d"]);
  });
});

describe("a failed call of a hosted server", () => {
  const T = "word ".repeat(1_000);
  const call = (error: unknown, output: string | null = null) => ({ type: "mcp_call", id: "m1", name: "q", server_label: "s", arguments: "{}", status: "failed", output, error });
  const raw = (event: object) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const run = (one: object) => {
    const reply = { id: "r", object: "response", created_at: 1, model: "m" };
    return [
      raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
      raw({ type: "response.output_item.added", output_index: 0, item: one }),
      raw({ type: "response.output_item.done", output_index: 0, item: one }),
      raw({ type: "response.completed", response: { ...reply, status: "completed", output: [one] } }),
      { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "m1", name: "q", arguments: "{}", status: "failed", providerData: one } } },
      { type: "__host_error__", code: "x", message: T },
    ];
  };
  it.each([
    ["an error of the server", { type: "http_error", code: 500, message: T }, null],
    ["an error and an output", { type: "http_error", code: 500, message: T }, T],
    ["what its tool said", { type: "mcp_tool_execution_error", content: [{ type: "text", text: T }] }, null],
    ["a text", T, null],
  ])("%s: its text is cleaned once in the whole run", (_, error, output) => {
    for (const options of [{}, { carryErrorText: true }, { carryErrorText: true, carryDiagnostics: true, carryOriginal: true }]) {
      reads.length = 0;
      const n = createOpenaiNormalizer({ invokeId: "i", ...options });
      const events = [...run(call(error, output)).flatMap((e) => n.push(e as never)), ...n.flush()];
      expect(events.some((e) => e.type === "turn.error")).toBe(true);
      expect(reads.filter((text) => text.length >= T.length)).toHaveLength(1);
    }
  });
});
