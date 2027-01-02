// The pages that a web search read or opened, and those that a reply cites: each by the address that core gives for it.
import { describe, expect, it, vi } from "vitest";

const LEFT_OUT = "https://left-out.example/a";
vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  const publicLink = (link: string, options?: Parameters<typeof core.publicLink>[1]) => core.publicLink(link, options).replace("before.example", "after.example");
  const publicTitle = (title: string) => (core.isLink(title) ? publicLink(title) : title);
  const publicErrorText = (text: string) => core.publicErrorText(text).replaceAll("words.example", "other-words.example");
  const publicData = (address: string, options?: Parameters<typeof core.publicData>[1]) => core.publicData(address, options).replaceAll("words.example", "other-words.example");
  return { ...core, publicData, publicErrorText, publicLink, publicTitle, addressWithoutLogin: (address: string) => (address === LEFT_OUT ? "[removed]" : core.addressWithoutLogin(address)) };
});
const { createOpenaiNormalizer } = await import("./index.js");

const reply = { id: "r", object: "response", created_at: 1, model: "m" };
const raw = (event: object) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
function eventsOf(action: object) {
  const item = { type: "web_search_call", id: "ws_1", status: "completed", action };
  const n = createOpenaiNormalizer({ invokeId: "i" });
  return [
    raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
    raw({ type: "response.output_item.added", output_index: 0, item }),
    raw({ type: "response.output_item.done", output_index: 0, item }),
    raw({ type: "response.completed", response: { ...reply, status: "completed", output: [item] } }),
    { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: item } } },
  ].flatMap((event) => n.push(event as never));
}
const sourcesOf = (...urls: string[]): string[] => eventsOf({ type: "search", query: "w", sources: urls.map((url) => ({ type: "url", url })) }).flatMap((e) => (e.type === "source" ? [String(e.sourceId)] : []));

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
  it("have one address in every event, and two that core gives the same address are one source", () => {
    const [before, after] = ["https://before.example/a", "https://after.example/a"];
    const events = eventsOf({ type: "search", query: "w", sources: [before, after, pages[0]].map((url) => ({ type: "url", url })) });
    expect(JSON.stringify(events)).not.toContain("before.example");
    expect(events.filter((e) => e.type === "source")).toMatchObject([after, pages[0]].map((url) => ({ sourceId: url, source: { url } })));
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ data: [after, after, pages[0]].map((url) => ({ url })) }] });
  });
  it.each(["open_page", "find_in_page"])("the same for a page that it opened: %s", (type) => {
    const events = eventsOf({ type, url: "https://before.example/a", ...(type === "find_in_page" ? { pattern: "p" } : {}) });
    expect(JSON.stringify(events)).not.toContain("before.example");
    expect(events.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { url: "https://after.example/a" } });
  });
});

describe("a page that a reply cites", () => {
  const url = "https://before.example/a";
  const place = { title: "t", start_index: 0, end_index: 5 };
  const streamed = (annotation: object) => {
    const message = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [annotation] }] };
    return [
      raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
      raw({ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } }),
      raw({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "m", delta: "Hello" }),
      raw({ type: "response.output_text.annotation.added", output_index: 0, content_index: 0, item_id: "m", annotation_index: 0, annotation }),
      raw({ type: "response.completed", response: { ...reply, status: "completed", output: [message] } }),
    ];
  };
  const late = (annotation: object, id?: string) => [{ type: "run_item_stream_event", name: "message_output_created", item: { type: "message_output_item", rawItem: { type: "message", ...(id !== undefined ? { id } : {}), role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", providerData: { annotations: [annotation] } }] } } }];
  const cited = { type: "url_citation", url, ...place };
  const nested = { type: "url_citation", url_citation: { url, ...place } };
  it.each([
    ["with its text", streamed(cited)],
    ["with an address as its title", streamed({ ...cited, title: url })],
    ["with the same words as its title and its address", streamed({ ...cited, url: `${url} b`, title: `${url} b` })],
    ["a file whose name is an address", late({ type: "file_citation", file_id: "f", index: 0, filename: url }, "other")],
    ["in the form of Chat Completions", streamed(nested)],
    ["after its text", late(cited, "other")],
    ["after its text, in the other form", late(nested, "other")],
    ["in a message without an id", late(cited)],
  ])("%s", (_, natives) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const sent = JSON.stringify([...natives.flatMap((event) => n.push(event as never)), ...n.flush()]);
    expect([sent.includes("after.example"), sent.includes("before.example")]).toEqual([true, false]);
  });
});

describe("the address of what a tool of OpenAI gave", () => {
  const of = (name: string, item: object) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    return n.push({ type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "h", name, status: "completed", providerData: { type: name, id: "h", ...item } } } } as never);
  };
  it("a picture of a program, and a found file whose name is an address", () => {
    const picture = of("code_interpreter_call", { code: "c", container_id: "k", outputs: [{ type: "image", url: "https://before.example/a.png" }] });
    expect(picture.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ type: "image", source: { url: "https://after.example/a.png" } }] });
    const files = of("file_search_call", { queries: ["q"], results: [{ file_id: "f", filename: "https://before.example/a", attributes: { page_url: "https://before.example/a b", page: 1, by: "https://before.example/c", note: "see https://before.example/d" }, text: "see https://before.example/b" }, { file_id: "g", filename: "before.example.pdf" }] });
    expect(files.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ data: [{ filename: "https://after.example/a", attributes: { page_url: "https://after.example/a b", page: 1, by: "https://after.example/c", note: "see https://before.example/d" }, text: "see https://before.example/b" }, { filename: "before.example.pdf" }] }] });
  });
});

describe("what stands beside a tool's result", () => {
  const url = "https://words.example/a";
  const read = "https://other-words.example/a";
  const data = (of: string) => ({ url: of, pages: [of], note: `see ${of} for more` });
  const result = (beside: object, status = "completed", executionStatus?: string) => {
    const call = { type: "function_call", callId: "c", name: "t", arguments: "{}", status: "completed" };
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const customData = { ...beside, structuredContent: data(url), _meta: { "a.example/link": url } };
    return [
      { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: call } },
      { type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", customData, ...(executionStatus !== undefined ? { executionStatus } : {}), rawItem: { type: "function_call_result", callId: "c", name: "t", status, output: { type: "text", text: "No" } } } },
    ]
      .flatMap((event) => n.push(event as never))
      .find((e) => e.type === "tool.done");
  };

  it.each([
    ["that the app marks as failed", { isError: true }, "completed", "executed"],
    ["that the SDK marks as cut short", {}, "incomplete", "executed"],
    ["of a call that did not run", {}, "completed", undefined],
  ])("one %s: an address is read like any text", (_, beside, status, ran) => {
    expect(result(beside, status, ran)).toMatchObject({ structuredContent: data(read), _meta: { "a.example/link": read } });
  });
  it("CONTROL: one that worked stays as the tool gave it", () => {
    expect(result({}, "completed", "executed")).toMatchObject({ outcome: "ok", structuredContent: data(url), _meta: { "a.example/link": url } });
  });
});

describe("each part of a tool's result", () => {
  const KEY = `sk-proj-${"Ab12Cd34Ef56Gh78".repeat(3)}`;
  const url = "https://words.example/a.png";
  const read = "https://other-words.example/a.png";
  const output = [
    { type: "input_text", text: "No" },
    { type: "input_image", image: url, providerData: { from: url } },
    { type: "input_file", file: { url }, filename: url },
    { type: "input_file", file: { id: "file_words.example" }, filename: "a.pdf" },
    { type: "input_image", image: { data: "aGVsbG8=", mediaType: "image/png" } },
    { type: "input_image", image: { id: "file_1" }, providerData: { data: KEY } },
  ];
  const parts = (of: string) => [
    { type: "text", text: "No" },
    { type: "image", source: { type: "url", url: of }, providerMetadata: { providerData: { from: of } } },
    { type: "file", source: { type: "url", url: of }, filename: of },
    { type: "file", source: { type: "file", fileId: "file_words.example" }, filename: "a.pdf" },
    { type: "image", source: { type: "base64", mediaType: "image/png", data: "aGVsbG8=" } },
    { type: "image", source: { type: "file", fileId: "file_1" }, providerMetadata: { providerData: { data: of === url ? KEY : "[removed]" } } },
  ];
  const content = (status: string, beside: object) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const native = { type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", ...beside, rawItem: { type: "function_call_result", callId: "c", name: "t", status, output } } };
    const done = n.push(native as never).find((e) => e.type === "tool.done");
    return done?.type === "tool.done" ? done.content : undefined;
  };
  it.each([
    ["one that failed", "incomplete", { executionStatus: "executed" }],
    ["one of a call that did not run", "completed", {}],
    ["one that the app marks as failed", "completed", { executionStatus: "executed", customData: { isError: true } }],
  ])("%s: whatever a text is for, it is read like the result's", (_, status, beside) => {
    expect(content(status, beside)).toEqual(parts(read));
  });
  it("CONTROL: one that worked stays as the tool gave it", () => {
    expect(content("completed", { executionStatus: "executed" })).toEqual(parts(url));
  });
  describe("the data beside a failed result's text", () => {
    const picture = `data:image/png;base64,${Buffer.from("any bytes?>".repeat(3000)).toString("base64url")}`;
    const page = "https://shop.example/p?q=1&page=2";
    const data = (given: { readonly structuredContent: unknown; readonly _meta?: unknown }, status: string) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const rawItem = { type: "function_call_result", callId: "c", name: "t", status, output: [{ type: "input_text", text: "t" }] };
      const done = n.push({ type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", executionStatus: "executed", customData: given, rawItem } } as never).find((e) => e.type === "tool.done");
      return done?.type === "tool.done" ? { structuredContent: done.structuredContent, _meta: done._meta } : undefined;
    };
    it.each(["incomplete", "completed"])("CONTROL: a page's link and a picture's bytes stay (%s)", (status) => {
      const given = { structuredContent: { url: page, list: [picture], deep: { photo: picture } }, _meta: { "a.example/url": page } };
      expect(data(given, status)).toEqual(given);
    });
    it("what stands before a file's bytes is read, and the bytes stay", () => {
      const address = (of: string) => `data:image/png;from=${of};base64,aGVsbG8=`;
      const given = { structuredContent: { list: [address("words.example")], photo: `data:image/png;base64,${KEY}` } };
      expect(data(given, "incomplete")?.structuredContent).toEqual({ list: [address("other-words.example")], photo: "data:image/png;base64,[removed]" });
      expect(data(given, "completed")?.structuredContent).toEqual(given.structuredContent);
    });
  });
  describe("a file that stands in its address", () => {
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    const given = (address: string, status: string) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const rawItem = { type: "function_call_result", callId: "c", name: "t", status, output: [{ type: "input_file", file: { url: address } }] };
      const done = n.push({ type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", executionStatus: "executed", rawItem } } as never).find((e) => e.type === "tool.done");
      return done?.type === "tool.done" ? JSON.stringify(done.content) : undefined;
    };
    it.each([
      ["a picture", `data:image/png;base64,${base64("any bytes")}`],
      ["a picture in the letters of an address", `data:image/png;base64,${"-_".repeat(200)}`],
      ["an ordinary text", "data:text/plain,Hello%20world"],
      ["a very long one", `data:text/plain;base64,${base64("ordinary words. ".repeat(100_000))}`],
    ])("CONTROL: %s is the same in both", (_, address) => {
      const failed: unknown = JSON.parse(given(address, "incomplete") ?? "");
      expect(failed).toEqual(JSON.parse(given(address, "completed") ?? "-"));
    });
  });
  it("what a tool of OpenAI's gave before it failed, too", () => {
    const given = (status: string) => {
      const item = { type: "code_interpreter_call", id: "h", status, code: "c", container_id: "k", outputs: [{ type: "image", url: "https://a.example/words.example" }] };
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const events = [
        raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
        raw({ type: "response.output_item.added", output_index: 0, item }),
        raw({ type: "response.output_item.done", output_index: 0, item }),
      ].flatMap((event) => n.push(event as never));
      const done = events.find((e) => e.type === "tool.done");
      return done?.type === "tool.done" ? done.content : undefined;
    };
    expect(given("failed")).toEqual([{ type: "image", source: { type: "url", url: "https://a.example/other-words.example" } }]);
    expect(given("completed")).toEqual([{ type: "image", source: { type: "url", url: "https://a.example/words.example" } }]);
  });
});
