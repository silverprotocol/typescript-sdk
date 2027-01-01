// The addresses and the titles that Anthropic's servers name beside an answer.
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, publicLink, Reducer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const word = ["Mango", "7x2"].join("");
const PAGES: ReadonlyArray<readonly [string, string]> = [
  [`https://me:${word}@a.example/x?a=1#b`, "https://[removed]@a.example/x?a=1#b"],
  ["HTTPS://A.example/x y", "HTTPS://A.example/x y"],
  ["https://a.example/?mail=me@b.example", "https://a.example/?mail=me@b.example"],
  [`https://a.example/x?api_key=${word}`, "https://a.example/x?api_key=[removed]"],
  ["doc 1", "doc 1"],
];
const WORDS = `Notes on https://me:${word}@a.example/x`;

const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
const message = (content: JsonValue[]): Json => ({ id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage });
const stream = (event: Json): Json => frame("stream_event", { event });
const whole = (block: Json): Json[] => [frame("assistant", { message: message([block]) })];
const streamed = (block: Json, deltas: Json[] = []): Json[] => {
  const events: Json[] = [
    { type: "message_start", message: message([]) },
    { type: "content_block_start", index: 0, content_block: block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index: 0, delta })),
    { type: "content_block_stop", index: 0 },
    { type: "message_stop" },
  ];
  return events.map(stream);
};

function run(frames: readonly Json[]) {
  const n = createClaudeNormalizer({ invokeId: "i" });
  const events = [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  const fold = new Reducer();
  for (const e of events) {
    expect(AgEvent.safeParse(e).success).toBe(true);
    fold.push(e);
  }
  return { events, saved: JSON.stringify(fold.result()) };
}

describe("an address that Anthropic's servers name", () => {
  const cited = (page: string): Json[] => [
    { type: "web_search_result_location", cited_text: "c", url: page, title: "t", encrypted_index: "e" },
    { type: "search_result_location", cited_text: "c", source: page, title: "t", search_result_index: 0, start_block_index: 0, end_block_index: 1 },
  ];
  it.each(PAGES)("has no login in a citation, whole and streamed: %j", (page, link) => {
    for (const frames of [
      whole({ type: "text", text: "x", citations: cited(page) }),
      streamed({ type: "text", text: "" }, [{ type: "text_delta", text: "x" }, ...cited(page).map((citation) => ({ type: "citations_delta", citation }))]),
    ]) {
      const { events, saved } = run(frames);
      const ends = events.flatMap((e) => (e.type === "text.end" ? [e.citations] : []));
      expect(ends).toMatchObject([[{ kind: "url", url: link, encryptedIndex: "e" }, { kind: "block", source: link }]]);
      expect(saved).not.toContain(word);
    }
  });

  const search = (page: string): Json => ({ type: "web_search_tool_result", tool_use_id: "s", content: [{ type: "web_search_result", url: page, title: "t", encrypted_content: "e", page_age: null }] });
  const fetched = (page: string): Json => ({ type: "web_fetch_tool_result", tool_use_id: "s", content: { type: "web_fetch_result", url: page, retrieved_at: null, content: { type: "document", title: "t", source: { type: "text", media_type: "text/plain", data: "d" } } } });
  it.each(PAGES)("has none in the result of a search or of a page, whole and streamed, and the rest stays: %j", (page, link) => {
    for (const block of [search, fetched]) {
      for (const go of [whole, streamed]) {
        const { events, saved } = run(go(block(page)));
        expect(events.flatMap((e) => (e.type === "content.block" ? [e.block] : []))).toEqual([{ type: "provider-raw", vendor: "anthropic", raw: block(link) }]);
        expect(saved).not.toContain(word);
      }
    }
  });

  const titled = (title: string): Json[] => [
    { type: "web_search_result_location", cited_text: WORDS, url: "https://a.example/", title, encrypted_index: "e" },
    { type: "search_result_location", cited_text: WORDS, source: "s", title, search_result_index: 0, start_block_index: 0, end_block_index: 1 },
    { type: "char_location", cited_text: WORDS, document_index: 0, document_title: title, start_char_index: 0, end_char_index: 1, file_id: null },
    { type: "page_location", cited_text: WORDS, document_index: 0, document_title: title, start_page_number: 1, end_page_number: 2, file_id: null },
    { type: "content_block_location", cited_text: WORDS, document_index: 0, document_title: title, start_block_index: 0, end_block_index: 1, file_id: null },
  ];
  const [link, without] = PAGES[0]!;
  it.each([[link, without], [WORDS, WORDS], ["Turin", "Turin"]])("is read in a title only if the title is nothing else, and a quoted text stays: %j", (title, goes) => {
    const { events } = run(whole({ type: "text", text: "x", citations: titled(title) }));
    expect(events.flatMap((e) => (e.type === "text.end" ? (e.citations ?? []) : []))).toMatchObject(Array.from({ length: 5 }, () => ({ title: goes, citedText: WORDS })));
    const result = (one: string): Json => ({ type: "web_search_tool_result", tool_use_id: "s", content: [{ type: "web_search_result", url: "https://a.example/", title: one, encrypted_content: "e", page_age: null }] });
    expect(run(whole(result(title))).events.flatMap((e) => (e.type === "content.block" ? [e.block] : []))).toEqual([{ type: "provider-raw", vendor: "anthropic", raw: result(goes) }]);
  });

  it.each([["with a blank", `https://me:${word} 2@a.example/x`], ["in a text", `see https://me:${word}@a.example/x`], ["ordinary", "https://a.example/x y"]])("goes out the same in a title that repeats it: %s", (_, page) => {
    const both: Json[] = [
      { type: "web_search_result_location", cited_text: "c", url: page, title: page, encrypted_index: "e" },
      { type: "search_result_location", cited_text: "c", source: page, title: page, search_result_index: 0, start_block_index: 0, end_block_index: 1 },
    ];
    const cites = run(whole({ type: "text", text: "x", citations: both }));
    const goes = cites.events.flatMap((e) => (e.type === "text.end" ? (e.citations ?? []) : []));
    const link = publicLink(page);
    expect(goes).toMatchObject([{ url: link, title: link }, { source: link, title: link }]);
    const found = { type: "web_search_tool_result", tool_use_id: "s", content: [{ type: "web_search_result", url: page, title: page, encrypted_content: "e", page_age: null }] };
    const opened = { type: "web_fetch_tool_result", tool_use_id: "s", content: { type: "web_fetch_result", url: page, retrieved_at: null, content: { type: "document", title: page, source: { type: "text", media_type: "text/plain", data: "d" } } } };
    for (const saved of [cites.saved, run(whole(found)).saved, run(whole(opened)).saved]) {
      expect(saved).not.toContain(word);
      expect(saved.includes(page)).toBe(!page.includes(word));
    }
  });

  it("doesn't change the message that the app holds", () => {
    const frames = whole(search(PAGES[0]![0]));
    const before = JSON.stringify(frames);
    run(frames);
    expect(JSON.stringify(frames)).toBe(before);
  });

  it("leaves out a citation whose address is no text", () => {
    const { events } = run(whole({ type: "text", text: "x", citations: [{ type: "web_search_result_location", cited_text: "c", url: 1, title: "t", encrypted_index: "e" }] }));
    expect(events.flatMap((e) => (e.type === "text.end" ? (e.citations ?? []) : []))).toEqual([]);
  });
});
