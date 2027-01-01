// What a client gets of the address of a source or a citation. What core takes out of one is tested in core.
import { describe, expect, it, vi } from "vitest";
import { createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicLink: (link: string) => `${link}#read`, publicTitle: (title: string) => `${title}#title` }));

const PAGE = "https://docs.example/a?page=2";
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const source = { type: "source", sourceType: "url", id: "s", url: PAGE, title: "T" };
const metadata = {
  openai: { annotations: [{ type: "url_citation", url: PAGE, title: "T", start_index: 0, end_index: 3 }] },
  anthropic: {
    citations: [
      { type: "web_search_result_location", url: PAGE, title: "T", cited_text: "See" },
      { type: "search_result_location", source: PAGE, title: "T", cited_text: "See" },
    ],
  },
};
const textEnd = { type: "text-end", id: "0", citations: [{ source, startIndex: 0, endIndex: 3 }, { source, startIndex: "x" }], providerMetadata: metadata };
const parts = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, source, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: `See ${PAGE}` }, textEnd, { type: "finish-step", finishReason: "stop", usage, response: {} }, { type: "finish", finishReason: "stop", totalUsage: usage }];
const n = createVercelNormalizer();
const events = [...parts.flatMap((p) => n.push(p)), ...n.flush()] as { type: string; [k: string]: unknown }[];
const one = (type: string) => events.find((e) => e.type === type)!;

describe("the address of a source or a citation", () => {
  it("of a source goes through core's rule", () => {
    expect(one("source")["source"]).toMatchObject({ url: `${PAGE}#read`, title: "T#title" });
  });
  it("a title and an id that are the address get what the address gets", () => {
    const event = createVercelNormalizer().push({ ...source, id: PAGE, title: PAGE }).at(-1) as unknown as { sourceId: string; source: { id: string; url: string; title: string } };
    expect([event.source.url, event.source.title, event.sourceId]).toEqual([`${PAGE}#read`, `${PAGE}#read`, `${PAGE}#read`]);
  });
  it("so does each one in what the provider says of a text", () => {
    const meta = one("text.end")["providerMetadata"] as typeof metadata;
    expect(meta.openai.annotations[0]!.url).toBe(`${PAGE}#read`);
    expect(meta.anthropic.citations.map((c) => c.url ?? c.source)).toEqual([`${PAGE}#read`, `${PAGE}#read`]);
  });
  it("so does a citation's, with a place in the text or without one", () => {
    expect(one("text.end")["citations"]).toMatchObject([{ kind: "url", url: `${PAGE}#read`, citedText: "See" }]);
    expect(one("ext.vercel.citations")).toMatchObject({ citations: [{ source: { url: `${PAGE}#read` } }] });
  });
  it("what an MCP tool returned as its failure is read as a text instead: a signed link loses what signs it there, not where a page is named", () => {
    const signed = `https://files.example/a?X-Amz-Expires=60&X-Amz-Signature=${"0a1b".repeat(16)}`;
    const call = { toolCallId: "c", toolName: "t", input: {}, toolMetadata: { clientName: "m" } };
    const output = { isError: true, content: [{ type: "resource_link", uri: signed, name: "n" }, { type: "text", text: signed }], structuredContent: { url: signed } };
    const n = createVercelNormalizer();
    const out = [...parts.slice(0, 2), { ...source, url: signed }, { type: "tool-call", ...call }, { type: "tool-result", ...call, output }].flatMap((p) => n.push(p));
    const failed = JSON.stringify(out.find((e) => e.type === "tool.done"));
    expect(failed).toContain("https://files.example/a?X-Amz-Expires=60");
    expect(failed).not.toContain("0a1b0a1b");
    expect(failed).not.toContain("#read");
    expect(JSON.stringify(out.find((e) => e.type === "source" || e.type === "ext.vercel.frame"))).toContain(signed);
  });
  it("Google's own pointer to a page that its search found stays as it is, and nothing that only looks like one", () => {
    const pointer = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ-x_9";
    const urlOf = (url: string) => ((createVercelNormalizer().push({ ...source, url }).at(-1) as unknown as { [k: string]: unknown })["source"] as { url: string }).url;
    for (const url of [pointer, `${pointer}==`, `${pointer}%3D`]) expect(urlOf(url)).toBe(url);
    for (const url of [`${pointer}?a=1`, `${pointer}/b`, `${pointer}\n`, ` ${pointer}`, pointer.replace("https", "http"), pointer.replace(".com/", ".com.example/"), pointer.replace("://", "://me@")]) expect(urlOf(url)).toBe(`${url}#read`);
  });
  it("the model's own text stays as it is", () => {
    expect(one("text.delta")).toMatchObject({ delta: `See ${PAGE}` });
  });
});
