/**
 * An address in a recording names only a host of corpus-hosts.json, so that nobody else's page gets into this public corpus.
 *
 * What this test does NOT see: a third party's text without an address, such as a page's title or a quoted sentence, and a
 * host without `http://` or `https://` before it. For those there is the capture script: a run with a web search is never
 * written into the corpus (capture-cli.ts).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";

const ROOT = join(import.meta.dirname, "..");
const { hosts } = JSON.parse(readFileSync(join(ROOT, "src", "corpus-hosts.json"), "utf8")) as { hosts: { [host: string]: string } };
/** Names that belong to nobody (RFC 2606, RFC 6761), and this machine. */
const NOBODYS = /(?:^|\.)(?:example|test|invalid|localhost|local)$|(?:^|\.)example\.(?:com|net|org)$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[/;

/** The hosts of every address in every text and member name, also in a text that holds JSON or an escaped address. */
export function hostsIn(value: JsonValue): Set<string> {
  const found = new Set<string>();
  const read = (text: string): void => {
    const plain = /%3a%2f%2f/i.test(text) ? `${text} ${text.replace(/%3a/gi, ":").replace(/%2f/gi, "/")}` : text;
    // JSON inside JSON can write a slash as `\\/`.
    for (const [, host] of plain.replaceAll("\\/", "/").matchAll(/https?:\/\/(?:[^\s/@"'<>]*@)?(\[[^\]]*\]|[^\s/:?#"'<>()\[\]{}\\,;|`]+)/gi)) found.add(host!.toLowerCase().replace(/\.$/, ""));
  };
  const walk = (v: JsonValue): void => {
    if (typeof v === "string") read(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) (read(k), walk(x));
  };
  walk(value);
  return found;
}
const filesIn = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
const FILES = ["corpus", "fixtures"].flatMap((d) => filesIn(join(ROOT, d)));
const read = (file: string): JsonValue => {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
};
const USED = new Map(FILES.map((file) => [file.slice(ROOT.length + 1), [...hostsIn(read(file))].filter((h) => !NOBODYS.test(h))] as const));

describe("the hosts that a recording may name", () => {
  it("no file names another one", () => {
    expect(FILES.length).toBeGreaterThan(500);
    expect([...USED].flatMap(([file, used]) => used.filter((h) => !Object.hasOwn(hosts, h)).map((h) => `${file}: ${h}`))).toEqual([]);
  });

  it("a recording with invented content names nobody's host at all", () => {
    const invented = [...USED].filter(([file]) => /^corpus\/.+\.(?:native|agjson)\.json$/.test(file) && (read(join(ROOT, file.replace(/\.(?:native|agjson)\.json$/, ".provenance.json"))) as { kind?: string }).kind === "capture-invented");
    expect(invented.length).toBeGreaterThan(0);
    expect(invented.filter(([, used]) => used.length > 0)).toEqual([]);
  });

  it("each entry has its reason, and is still needed", () => {
    const used = new Set([...USED.values()].flat());
    for (const [host, reason] of Object.entries(hosts)) {
      expect(reason.length, host).toBeGreaterThan(15);
      expect(used.has(host), `${host} is in no recording any more`).toBe(true);
    }
  });

  it.each<[string, JsonValue]>([
    ["in a text", { a: ["see https://news.site.org/x."] }],
    ["in a Markdown link", "([site](https://news.site.org/x))"],
    ["in JSON that a tool gave as a text", { output: JSON.stringify({ url: "http://News.Site.org:8080/x" }) }],
    ["with escaped slashes", "{\"url\":\"https:\\/\\/news.site.org\\/x\"}"],
    ["escaped inside another address", "https://search.example/?q=https%3A%2F%2Fnews.site.org%2Fx"],
    ["in a member's name", { "https://news.site.org": 1 }],
    ["behind a user", "https://me:pw@news.site.org/"],
  ])("control: found %s", (_, value) => {
    expect([...hostsIn(value)].filter((h) => !NOBODYS.test(h))).toEqual(["news.site.org"]);
  });

  it("control: names that belong to nobody pass, one that only looks like them doesn't", () => {
    const seen = [...hostsIn("https://rivers.example/a http://127.0.0.1:1/ http://localhost/ https://www.example.com https://example.com.site.org https://myexample.com")];
    expect(seen.filter((h) => !NOBODYS.test(h))).toEqual(["example.com.site.org", "myexample.com"]);
  });
});
