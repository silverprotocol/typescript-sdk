import { describe, expect, it } from "vitest";
import { AgEvent, reduce } from "@silverprotocol/core";
import { createPiNormalizer, PI_HOST_PROVIDER_EVENT } from "./index.js";

type Obj = { [k: string]: any };
const raw = (data: unknown) => ({ type: PI_HOST_PROVIDER_EVENT, data });
const text = (t: string) => ({ type: "text", text: t });
const reply = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", api: "x", provider: "p", model: "m", content, stopReason: "stop", thinkingLevel: "off", timestamp: 1, ...more });
/** One reply as Pi streams it: all raw events first, because Pi reads ahead of what it sends on. */
const streamed = (raws: Obj[], m: Obj): Obj[] => [
  { type: "turn_start" }, ...raws.map(raw), { type: "message_start", message: { ...m, content: [], stopReason: "pending" } },
  ...m["content"].flatMap((c: Obj, contentIndex: number) => (c["type"] !== "text" ? [] : ["text_start", "text_delta", "text_end"].map((type) => ({ type: "message_update", message: m, assistantMessageEvent: { type, contentIndex, delta: c["text"], content: c["text"] } })))),
  { type: "message_end", message: m }, { type: "turn_end", message: { ...m }, toolResults: [] },
];
function run(...replies: Obj[][]) {
  const pi = createPiNormalizer({ invokeId: "r" });
  const out: Obj[] = [...[{ type: "agent_start" }, ...replies.flat(), { type: "agent_end", messages: [] }].flatMap((e) => pi.push(e)), ...pi.flush()];
  for (const e of out) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  const { result, needsResync } = reduce(out as AgEvent[]);
  expect(needsResync).toBe(false);
  const texts = result.messages.flatMap((m) => m.content).filter((b) => b.type === "text") as Obj[];
  return { out, texts, turn: result.turns[0] as Obj, of: (type: string) => out.filter((e) => e["type"] === type) };
}

const url = (u: string, start: number, end: number) => ({ type: "url_citation", url: u, title: "T", start_index: start, end_index: end });
const openai = (output_index: number, content: Obj[], more: Obj = {}) => [{ type: "response.output_item.added", output_index, item: { type: "message", content: [], ...more } }, { type: "response.output_item.done", output_index, item: { type: "message", content, ...more } }];
const cites = (texts: Obj[]) => texts.map((b) => (b["citations"] ?? []).map((c: Obj) => [c["url"] ?? c["sourceIds"], c["citedText"], c["startIndex"]]));

describe("what an app hands on of a provider's raw events", () => {
  it("puts each citation of OpenAI on its own text, with places in the joined parts", () => {
    const raws = [{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning" } }, ...openai(1, [{ type: "output_text", text: "See ", annotations: [] }, { type: "output_text", text: "Turin.", annotations: [url("https://a.test", 0, 5)] }], { phase: "commentary" }), ...openai(3, [{ type: "output_text", text: "Rome", annotations: [url("https://b.test", 0, 4), { type: "file_citation", file_id: "f" }] }])];
    const { texts } = run(streamed(raws, reply([{ type: "thinking", thinking: "t" }, text("See Turin."), { type: "toolCall", id: "c", name: "n", arguments: {} }, text("Rome")])));
    expect(cites(texts)).toEqual([[["https://a.test", "Turin", 4]], [["https://b.test", "Rome", 0]]]);
    expect(texts.map((b) => [b["phase"], b["providerMetadata"]?.["phase"]])).toEqual([["interim", "commentary"], [undefined, undefined]]);
    const last = run(streamed(openai(0, [{ type: "output_text", text: "Rome", annotations: [] }], { phase: "final_answer" }), reply([text("Rome")]))).texts;
    expect(last.map((b) => [b["phase"], b["providerMetadata"]?.["phase"]])).toEqual([[undefined, "final_answer"]]);
  });

  it("an address with a user name, a password or a key gets `[removed]` in their place, and any other goes out byte for byte", () => {
    const KEY = `sk-proj-${"MADEUP00".repeat(4)}`; // made up
    const pairs: [string, string][] = [
      [`https://a.test/p?q=1&api_key=${KEY}#part`, "https://a.test/p?q=1&api_key=[removed]#part"],
      ["https://joe:Made0UpPassw0rd77@a.test/p", "https://[removed]@a.test/p"],
      [`https://joe:Made0UpPassw0rd77@a.test/p?api_key=${KEY}`, "https://[removed]@a.test/p?api_key=[removed]"],
      [`https://a.test/${KEY}/p`, "https://a.test/[removed]/p"],
      ["https://a.test/item?key=blue-lamp-20&page=2", "https://a.test/item?key=[removed]&page=2"], // by its name alone, also a harmless one
      ...["https://a.test/p?q=a%20b&page=2&next_page_token=abc#x-y", "https://a.test/ü/%E4%BD%A0?x=[1]&&y=", "https://b.s3.test/k?X-Amz-Signature=0123456789abcdef0123456789abcdef&X-Amz-Expires=60", "www.a.test/plain", "a book on my shelf"].map((u): [string, string] => [u, u]),
    ];
    const start = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
    const cite = (citation: Obj) => ({ type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: { cited_text: "x", ...citation } } });
    const one = (...raws: Obj[]) => run(streamed(raws, reply([text("hi")])));
    for (const [came, goes] of pairs) {
      expect(one(start, cite({ type: "web_search_result_location", url: came, encrypted_index: "e" })).texts[0]!["citations"][0]["url"]).toBe(goes);
      expect(one(start, cite({ type: "search_result_location", source: came, search_result_index: 0, start_block_index: 0, end_block_index: 1 })).texts[0]!["citations"][0]["source"]).toBe(goes);
      expect(cites(one(...openai(0, [{ type: "output_text", text: "hi", annotations: [url(came, 0, 2)] }])).texts)[0]![0]![0]).toBe(goes);
      if (/^https:/.test(came)) expect(one({ candidates: [{ content: { parts: [{ text: "hi" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: came, title: "T" } }] } }] }).of("source")[0]!["source"]["url"]).toBe(goes);
    }
  });

  it("a title that is nothing but a link reads like the address beside it; words stay as they came", () => {
    const login = `joe:${"Made0Up"}Passw0rd77`;
    /** What goes out for a title, beside the address of its page or beside another one. */
    const beside = (address: string, title: string): Obj => run(streamed(openai(0, [{ type: "output_text", text: "hi", annotations: [{ ...url(address, 0, 2), title }] }]), reply([text("hi")]))).texts[0]!["citations"][0];
    const ofGoogle = (title: string) => run(streamed([{ candidates: [{ content: { parts: [{ text: "hi" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.test/p", title } }] } }] }], reply([text("hi")]))).of("source")[0]!["source"]["title"];
    for (const [link, goes] of [[`https://${login}@a.test/p`, "https://[removed]@a.test/p"], ["https://b.s3.test/k?X-Amz-Signature=0123456789abcdef0123456789abcdef", undefined]] as const) {
      expect([ofGoogle(link), beside("https://b.test", link)["title"], beside(link, link)["title"], beside(link, link)["url"]]).toEqual(Array(4).fill(goes ?? link));
    }
    for (const words of ["A page on paint", "Re:hi", "AC/DC", "a.test"]) expect([ofGoogle(words), beside("https://b.test", words)["title"]]).toEqual([words, words]);
  });

  it("an unknown reason of a blocked prompt goes out as it came if it is one word, and else without keys", () => {
    const blocked = (blockReason: string) => run(streamed([{ promptFeedback: { blockReason } }], reply([text("hi")]))).of("prompt.blocked").map((e) => e["reasonRaw"]);
    expect(blocked("NEW_REASON")).toEqual(["NEW_REASON"]);
    expect(blocked(`blocked for sk-proj-${"MADEUP00".repeat(4)} today`)).toEqual(["blocked for [removed] today"]);
  });

  it("puts each citation of Claude on its own text", () => {
    const cite = (index: number, citation: Obj) => ({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
    const start = (index: number, type: string) => ({ type: "content_block_start", index, content_block: { type, text: "" } });
    const raws = [start(0, "text"), start(1, "server_tool_use"), start(2, "web_search_tool_result"), start(3, "text"), cite(3, { type: "web_search_result_location", url: "https://a.test", title: null, cited_text: "x", encrypted_index: "e" }), cite(3, { type: "page_location", cited_text: "y", document_index: 0, document_title: null, start_page_number: 1, end_page_number: 2 }), cite(3, { type: "char_location", cited_text: 5 })];
    const { texts } = run(streamed(raws, reply([text("Let me look."), text("Turin")]))); // Pi leaves the search out
    expect(texts.map((b) => b["citations"])).toEqual([undefined, [{ kind: "url", url: "https://a.test", citedText: "x", encryptedIndex: "e", indexFrame: "response" }, { kind: "page", citedText: "y", documentIndex: 0, startPage: 1, endPage: 2 }]]);
  });

  it("sends Google's pages once each, and ties the text to them", () => {
    const page = (uri: string) => ({ web: { uri, title: "T" } });
    const chunk = (parts: Obj[], groundingMetadata?: Obj) => ({ candidates: [{ content: { parts }, ...(groundingMetadata !== undefined ? { groundingMetadata } : {}) }] });
    const supports = [{ segment: { startIndex: 0, endIndex: 5, text: "Turin" }, groundingChunkIndices: [1, 0, 7], confidenceScores: [0.9, 0.8, 0.1] }];
    const raws = [chunk([{ text: "t", thought: true }]), chunk([{ functionCall: {} }]), chunk([text("Tu")]), chunk([text("rin")], { groundingChunks: [page("https://a.test")] }), chunk([], { groundingChunks: [page("https://a.test"), page("https://b.test")], groundingSupports: supports })];
    const m = () => streamed(raws, reply([{ type: "thinking", thinking: "t" }, { type: "toolCall", id: "c", name: "n", arguments: {} }, text("Turin")]));
    const { texts, of } = run(m(), m());
    expect(of("source").map((e) => [e["sourceId"], e["source"].url])).toEqual([["source_r_1", "https://a.test"], ["source_r_2", "https://b.test"], ["source_r_3", "https://a.test"], ["source_r_4", "https://b.test"]]);
    expect(cites(texts)).toEqual([[[["source_r_2", "source_r_1"], "Turin", 0]], [[["source_r_4", "source_r_3"], "Turin", 0]]]);
  });

  it("names a document that the app searched, whatever its address, and of an unknown kind the name alone", () => {
    const of = (...groundingChunks: Obj[]) => run(streamed([{ candidates: [{ groundingMetadata: { groundingChunks } }] }], reply([text("x")])));
    for (const uri of ["https://wiki.corp.internal/a", "http://10.0.0.1/a", "gs://bucket/a", "HTTPS://WIKI.corp.internal/a"]) {
      const { out, of: all } = of({ retrievedContext: { uri, title: "a.pdf" } });
      expect(all("source")).toMatchObject([{ source: { type: "document", title: "a.pdf" } }]);
      expect(JSON.stringify(out)).not.toMatch(/corp|10\.0|bucket/i);
    }
    const { out, of: all } = of({ newKind: { uri: "https://wiki.corp.internal/a", title: "PRIVATE" } }, { [`sk-proj-${"MADEUP00".repeat(4)}`]: { uri: "https://b.test" } });
    expect(all("source")).toMatchObject([{ source: { type: "document" }, providerMetadata: { google: { groundingChunk: "newKind" } } }, { source: { type: "document" } }]);
    expect(JSON.stringify(out)).not.toMatch(/corp|PRIVATE|b\.test|MADEUP/);
    // What Google finds on the open web keeps its address.
    const open = of({ web: { uri: "https://a.test", title: "A" } }, { maps: { uri: "https://m.test", title: "M" } }, { image: { sourceUri: "https://i.test", imageUri: "https://i.test/1.png", title: "I" } });
    expect(open.of("source").map((e) => e["source"])).toEqual([{ url: "https://a.test", title: "A" }, { url: "https://m.test", title: "M" }, { url: "https://i.test", title: "I" }]);
  });

  it("many citations of one text cost no more than they bring", () => {
    const long = "word ".repeat(2_000);
    const cite = (from: number, to: number) => ({ type: "url_citation", url: "https://a.test", title: "A", start_index: from, end_index: to });
    const all = openai(0, [{ type: "output_text", text: long, annotations: Array.from({ length: 2_000 }, () => cite(0, long.length)) }]);
    const { out, texts } = run(streamed(all, reply([text(long)])));
    const cites_ = texts[0]!["citations"] as Obj[];
    expect([cites_.length, cites_.filter((c) => c["citedText"] === long).length, cites_.at(-1)!["endIndex"]]).toEqual([2_000, 1, long.length]);
    expect(JSON.stringify(out).length).toBeLessThan(3 * JSON.stringify(all).length);
  });

  it("a place that is none is left out, and the page stays", () => {
    const cite = (from: number, to: number) => ({ type: "url_citation", url: "https://a.test", title: "A", start_index: from, end_index: to });
    const { texts } = run(streamed(openai(0, [{ type: "output_text", text: "abc", annotations: [cite(0, -1), cite(2, 1), cite(-1, 2), cite(1, 2)] }]), reply([text("abc")])));
    expect((texts[0]!["citations"] as Obj[]).map((c) => [c["url"], c["citedText"], c["startIndex"], c["endIndex"]])).toEqual([...Array(3).fill(["https://a.test", "", undefined, undefined]), ["https://a.test", "b", 1, 2]]);
  });

  it("names a document that the app searched, and nothing of its text", () => {
    const raws = [{ candidates: [{ groundingMetadata: { groundingChunks: [{ retrievedContext: { uri: "gs://bucket/a.pdf", title: "a.pdf", text: "PRIVATE", ragChunk: { text: "PRIVATE" } } }] } }] }];
    const { of, out } = run(streamed(raws, reply([text("x")])));
    expect(of("source")).toMatchObject([{ source: { type: "document", title: "a.pdf" }, providerMetadata: { google: { groundingChunk: "retrievedContext" } } }]);
    expect(JSON.stringify(out)).not.toMatch(/PRIVATE|gs:/);
  });

  it("says that the model refused, with its words, on the turn that ends with it", () => {
    const responses = streamed(openai(0, [{ type: "refusal", refusal: "I can't" }]), reply([text("I can't")]));
    const chat = streamed([{ choices: [{ index: 0, delta: { refusal: "I " } }] }, { choices: [{ index: 0, delta: { refusal: "can't" } }] }], reply([]));
    const fine = streamed([], reply([text("yes")]));
    for (const refused of [responses, chat]) {
      const r = run(refused);
      expect(r.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "refusal" });
      expect(r.texts).toMatchObject([{ text: "I can't", providerMetadata: { type: "refusal" } }]);
      expect(run(refused, fine).turn["finishReason"]).toBe("stop");
      expect(run(fine, refused).turn["finishReason"]).toBe("refusal");
    }
  });

  it("says why Google blocked a prompt", () => {
    const failed = (blockReason: string) => run(streamed([{ promptFeedback: { blockReason } }], reply([], { stopReason: "error", errorMessage: "x" })));
    expect(failed("PROHIBITED_CONTENT").turn).toMatchObject({ outcome: { type: "error" }, promptBlocked: { reason: "prohibited" } });
    expect(failed("NEW").turn["promptBlocked"]).toEqual({ reason: "other", reasonRaw: "NEW" });
    expect(failed("BLOCK_REASON_UNSPECIFIED").of("prompt.blocked")).toEqual([]);
  });

  it("keeps nothing else of an event, and what one call says stays out of the next", () => {
    const without = run(streamed([], reply([text("a")])), streamed([], reply([text("b")]))).out;
    const odd = [undefined, null, 5, "x", [], { type: "new", secret: "PRIVATE" }, { type: "response.output_item.done", item: "x" }, { choices: [null] }, { choices: [{ delta: { content: "PRIVATE" } }] }, { candidates: [{ content: { parts: "x" }, groundingMetadata: { groundingChunks: [] } }] }, { type: "content_block_delta", index: 0, delta: { type: "citations_delta" } }] as Obj[];
    expect(run(streamed(odd, reply([text("a")])), streamed([], reply([text("b")]))).out).toEqual(without);
    const cited = run(streamed(openai(0, [{ type: "output_text", text: "a", annotations: [url("https://a.test", 0, 1)] }]), reply([text("a")])), streamed([], reply([text("b")])));
    expect(cites(cited.texts)).toEqual([[["https://a.test", "a", 0]], []]);
    const pi = createPiNormalizer({ invokeId: "r", carryOriginal: true });
    pi.flush();
    expect(pi.push(raw({ secret: "PRIVATE" }))).toEqual([]);
  });
});
