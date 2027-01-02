// The pages that a web search opened, and those that a reply cites: each by the address that core gives for it.
import { describe, expect, it, vi } from "vitest";

vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  const publicLink = (link: string, options?: Parameters<typeof core.publicLink>[1]) => core.publicLink(link, options).replace("before.example", "after.example");
  const publicTitle = (title: string) => core.publicTitle(title).replace(/^https:\/\/before\.example(?=\S*$)/, "https://after.example");
  const publicErrorText = (text: string) => core.publicErrorText(text).replaceAll("words.example", "other-words.example");
  const publicData = (address: string, options?: Parameters<typeof core.publicData>[1]) => core.publicData(address, options).replaceAll("words.example", "other-words.example");
  return { ...core, publicData, publicErrorText, publicLink, publicTitle };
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

describe("a page that a web search opened", () => {
  it.each(["open_page", "find_in_page"])("%s", (type) => {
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

describe("what stands beside a tool's result", () => {
  const url = "https://words.example/a";
  const result = (status: string, beside: object) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const native = { type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", ...beside, rawItem: { type: "function_call_result", callId: "c", name: "t", status, output: { type: "text", text: "No" } } } };
    return n.push(native as never).find((e) => e.type === "tool.done");
  };
  const data = { url, pages: [url], note: `see ${url} for more`, encrypted_content: url };
  const customData = { structuredContent: data, _meta: { ui: { resourceUri: url } } };
  const read = { url: "https://other-words.example/a", pages: ["https://other-words.example/a"], note: "see https://other-words.example/a for more", encrypted_content: url };

  it.each([
    ["one that failed", "incomplete", { customData, executionStatus: "executed" }],
    ["one of a call that did not run", "completed", { customData }],
  ])("%s: an address is read like any text", (_, status, beside) => {
    expect(result(status, beside)).toMatchObject({ structuredContent: read, uiData: read, _meta: { ui: { resourceUri: "https://other-words.example/a" } } });
  });
  it("one that failed, with its data in the SDK's own output", () => {
    expect(result("incomplete", { output: { structuredContent: data }, executionStatus: "executed" })).toMatchObject({ structuredContent: read });
  });
  it("CONTROL: one that worked stays as the tool gave it", () => {
    expect(result("completed", { customData, executionStatus: "executed" })).toMatchObject({ structuredContent: data, uiData: data, _meta: customData._meta });
  });
});

describe("what OpenAI says before a computer action", () => {
  const sent = (words: string) => {
    const check = { id: "cu_sc_67cb13b01eec81918904ecb3f4d57e8f", code: "malicious_instructions", message: words };
    const rawItem = { type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "wait" }, providerData: { pending_safety_checks: [check] } };
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const events = [
      { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem } },
      { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem } },
    ].flatMap((event) => n.push(event as never));
    return { check, card: events.find((e) => e.type === "tool.start"), question: events.find((e) => e.type === "hitl.ask") };
  };
  it("reads the same on the card as in the question", () => {
    const { check, card, question } = sent("Look at https://words.example/a twice.");
    const message = "Look at https://other-words.example/a twice.";
    expect(card).toMatchObject({ providerMetadata: { pendingSafetyChecks: [{ ...check, message }] } });
    expect(question).toMatchObject({ message: `OpenAI warns about this action:\n${message}` });
  });
  it("CONTROL: ordinary words stay", () => {
    const { check, card } = sent("The page asks for a password. Look twice: 12:30@hall, https://a.example/p?a=1#b.");
    expect(card).toMatchObject({ providerMetadata: { pendingSafetyChecks: [check] } });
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
    const n = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true });
    const native = { type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", ...beside, rawItem: { type: "function_call_result", callId: "c", name: "t", status, output } } };
    const done = n.push(native as never).find((e) => e.type === "tool.done");
    return done?.type === "tool.done" ? done.content : undefined;
  };
  it.each([
    ["one that failed", "incomplete", { executionStatus: "executed" }],
    ["one of a call that did not run", "completed", {}],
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
      const n = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true });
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
});
