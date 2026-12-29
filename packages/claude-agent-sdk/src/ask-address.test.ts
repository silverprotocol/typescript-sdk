// The address of an ask: only one of the web, without a sign-in in it. Any other stands nowhere in the ask.
import { AgEvent, type AgPausedAsk, HOST_ASK, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeInput, createClaudeNormalizer } from "./index.js";

const BAD = ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", "myapp://open", "//example.com/x", " javascript:alert(1)", "https://user:pass@example.com/in", "https://user@example.com", "https://:pass@example.com", "HTTP://User:Pass@Example.com", "https:/\\user:pass@example.com"];
const GOOD = ["https://example.com/in?a=1#b", "http://localhost:3000/x", "HTTPS://Example.com", "https://example.com/@user:pass"];
/** What the stream says of a question that the app reports: the ask, and the turn's end that names it. */
function reported(ask: AgPausedAsk): string {
  const n = createClaudeNormalizer({ invokeId: "i", threadId: "th" });
  const evs = [...n.push({ type: HOST_ASK, ask }), ...n.flush()];
  for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
  expect(evs.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
  return JSON.stringify(evs);
}
const copies = (url: string): AgPausedAsk => ({ askId: "a1", kind: "url", url, message: `Open ${url} now`, reason: url, metadata: { link: url, deep: [{ text: `see ${url}`, [url]: 1, keep: "kept" }] }, choices: [{ id: "c", label: `go to ${url}` }] });

describe("an address that a person is sent to", () => {
  it.each(BAD)("%s stands nowhere, and the ask still goes out", (url) => {
    const out = reported(copies(url));
    expect(out).not.toContain(JSON.stringify(url).slice(1, -1));
    expect(out).not.toMatch(/"url":"/);
    expect(out).toContain('"keep":"kept"');
    expect(out).toContain('"kind":"url"');
  });
  it.each(GOOD)("%s goes out with everything beside it", (url) => {
    const ask = copies(url);
    const n = createClaudeNormalizer({ threadId: "th" });
    expect(n.push({ type: HOST_ASK, ask }).find((e) => e.type === "hitl.ask")).toMatchObject(ask);
  });
  it("is gone in the form in which a browser writes it, too", () => {
    expect(reported({ askId: "a1", kind: "url", url: "https://user:pass@example.com", metadata: { seen: "https://user:pass@example.com/" } })).not.toContain("pass");
  });
  it("what ties the ask to its answer stays as it was, and what is no address spoils no text", () => {
    const out = reported({ askId: "x", kind: "url", url: "x", toolCallId: "x", message: "extra text", reason: "x" });
    expect(out).toContain('"askId":"x"');
    expect(out).toContain('"toolCallId":"x"');
    expect(out).toContain('"message":"extra text"');
    expect(out).not.toContain('"url":');
    expect(reported({ askId: "a1", kind: "url", url: "https://", message: "Open https:// now" })).not.toContain('"url":');
  });
  it("follows the same rule where an MCP server asks", () => {
    const ask = (url: string): JsonValue => JSON.parse(JSON.stringify(createClaudeInput().openAsks({ type: "elicitation", askId: "a1", request: { serverName: "s", mode: "url", message: `Open ${url}`, url } })[0]?.ask));
    for (const url of BAD) expect(ask(url), url).toEqual({ askId: "a1", kind: "url", message: "Open [removed]", duringRun: true });
    for (const url of GOOD) expect(ask(url), url).toEqual({ askId: "a1", kind: "url", message: `Open ${url}`, duringRun: true, url });
  });
});
