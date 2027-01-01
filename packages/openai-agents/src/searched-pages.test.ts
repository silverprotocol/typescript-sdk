// The pages that a web search read, as sources of the turn.
import { describe, expect, it, vi } from "vitest";

const LEFT_OUT = "https://left-out.example/a";
vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  return { ...core, addressWithoutLogin: (address: string) => (address === LEFT_OUT ? "[removed]" : core.addressWithoutLogin(address)) };
});
const { createOpenaiNormalizer } = await import("./index.js");

function sourcesOf(...urls: string[]): string[] {
  const item = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "w", sources: urls.map((url) => ({ type: "url", url })) } };
  const reply = { id: "r", object: "response", created_at: 1, model: "m" };
  const raw = (event: object) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const events = [
    raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
    raw({ type: "response.output_item.added", output_index: 0, item }),
    raw({ type: "response.output_item.done", output_index: 0, item }),
    raw({ type: "response.completed", response: { ...reply, status: "completed", output: [item] } }),
  ].flatMap((event) => n.push(event as never));
  return events.flatMap((e) => (e.type === "source" ? [String(e.sourceId)] : []));
}

describe("the pages that a web search read", () => {
  const pages = ["https://a.example/w", "http://b.example/?a=1#c"];
  it("are sources of the turn if new URL() can read their address", () => {
    const canParse = vi.spyOn(URL, "canParse").mockReturnValue(false);
    try {
      expect(sourcesOf(...pages, "no address")).toEqual(pages);
    } finally {
      canParse.mockRestore();
    }
  });
  it("are sources only if core leaves their address as it is", () => {
    expect(sourcesOf(pages[0]!, LEFT_OUT, pages[1]!)).toEqual(pages);
  });
});
