/**
 * What Pi drops of a provider's own stream: the pages an answer names, a refusal, a blocked prompt. An app can hand
 * the raw events on (`PI_HOST_PROVIDER_EVENT`). Only the facts below are kept of one, never the event.
 */
import { AgCitation, type AgEvent, type AgSourcePayload, publicErrorCode } from "@silverprotocol/core";

type Rec = { readonly [k: string]: unknown };
type Blocked = Pick<Extract<AgEvent, { type: "prompt.blocked" }>, "reason" | "reasonRaw">;
/** A page that Google names, and a part of the answer with the places of its pages in that list. */
type Page = { source: AgSourcePayload; kind?: string };
type Support = { start: number; end: number; text: string; pages: number[]; scores?: number[] };

/** One fact of a raw event. `key` names a text of the reply as the provider does. */
export type ProviderFact =
  | { fact: "text"; key: string }
  | { fact: "parts"; kinds: string[] }
  | { fact: "cites"; key: string; cites: AgCitation[] }
  | { fact: "pages"; pages: Page[]; supports: Support[] }
  | { fact: "refusal"; key?: string; text: string }
  | { fact: "phase"; key: string; phase: string }
  | ({ fact: "blocked" } & Blocked);

const rec = (v: unknown): Rec | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : undefined);
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const defined = (o: Rec): Rec => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
/** Citations that AgJSON can hold. One with a member of another type is left out. */
const valid = (all: Rec[]): AgCitation[] => all.flatMap((c) => { const parsed = AgCitation.safeParse(defined(c)); return parsed.success ? [parsed.data] : []; });

/** OpenAI's `url_citation`. `text`: that of its part, `before`: the length of the parts in front of it. The quotes of a
 *  part are together no longer than the part: many can span the same text. Beyond that, one has its place alone. */
function openaiCites(annotations: readonly unknown[], text: string, before: number): AgCitation[] {
  let room = text.length;
  return valid(annotations.flatMap((raw) => {
    const a = rec(raw);
    const c = rec(a?.["url_citation"]) ?? a; // Chat Completions nests it
    if (a?.["type"] !== "url_citation" || c === undefined) return [];
    const [from, to] = [num(c["start_index"]), num(c["end_index"])];
    const [start, end] = (from ?? 0) < 0 || (to ?? 0) < (from ?? 0) ? [] : [from, to];
    const fits = start !== undefined && end !== undefined && end <= text.length && end - start <= room;
    const cited = fits ? text.slice(start, end) : "";
    room -= cited.length;
    return [{ kind: "url", url: c["url"], title: c["title"], citedText: cited, indexFrame: "response", startIndex: start === undefined ? undefined : start + before, endIndex: end === undefined ? undefined : end + before }];
  }));
}

function anthropicCite(c: Rec): Rec[] {
  const place = { citedText: c["cited_text"], title: c["document_title"], documentIndex: c["document_index"] };
  switch (c["type"]) {
    case "char_location": return [{ ...place, kind: "char", startCharIndex: c["start_char_index"], endCharIndex: c["end_char_index"], indexFrame: "source" }];
    case "page_location": return [{ ...place, kind: "page", startPage: c["start_page_number"], endPage: c["end_page_number"] }];
    case "content_block_location": return [{ ...place, kind: "block", startBlockIndex: c["start_block_index"], endBlockIndex: c["end_block_index"] }];
    case "web_search_result_location": return [{ kind: "url", citedText: c["cited_text"], url: c["url"], title: c["title"], encryptedIndex: c["encrypted_index"], indexFrame: "response" }];
    case "search_result_location": return [{ kind: "block", citedText: c["cited_text"], title: c["title"], source: c["source"], documentIndex: c["search_result_index"], startBlockIndex: c["start_block_index"], endBlockIndex: c["end_block_index"] }];
    default: return [];
  }
}

/** What Google finds on the open web. Another chunk is a document of the app, whose address is nobody's business, or of a kind that nobody here knows. */
const PUBLIC_PAGE: ReadonlySet<string> = new Set(["web", "maps", "image"]);

/** One of Google's grounding chunks. The text that a search tool of the app read is not taken: it can hold more of a private document than the answer shows. */
function googlePage(raw: unknown): Page {
  const chunk = rec(raw) ?? {};
  const kind = Object.keys(chunk).find((k) => rec(chunk[k]) !== undefined);
  const held = (kind === undefined ? undefined : rec(chunk[kind])) ?? {};
  const isPublic = kind !== undefined && PUBLIC_PAGE.has(kind);
  const title = isPublic || kind === "retrievedContext" ? str(held["title"]) : undefined;
  const uri = isPublic ? (str(held["uri"]) ?? str(held["sourceUri"])) : undefined;
  const link = uri !== undefined && /^https?:/i.test(uri);
  const name = kind === "web" ? undefined : publicErrorCode(kind);
  return { source: link ? { url: uri, ...(title !== undefined ? { title } : {}) } : { type: "document", ...(title !== undefined ? { title } : {}) }, ...(name !== undefined ? { kind: name } : {}) };
}

function googleSupport(raw: unknown): Support[] {
  const s = rec(raw);
  const segment = rec(s?.["segment"]) ?? {};
  const pages = arr(s?.["groundingChunkIndices"]).filter((i): i is number => Number.isInteger(i) && (i as number) >= 0);
  const end = num(segment["endIndex"]);
  if (pages.length === 0 || end === undefined) return [];
  const scores = arr(s?.["confidenceScores"]).filter((x): x is number => num(x) !== undefined);
  return [{ start: num(segment["startIndex"]) ?? 0, end, text: str(segment["text"]) ?? "", pages, ...(scores.length === pages.length ? { scores } : {}) }];
}

const BLOCK_REASON: { [k: string]: Blocked["reason"] } = { SAFETY: "safety", BLOCKLIST: "blocklist", PROHIBITED_CONTENT: "prohibited" };

/** The facts of one raw event of Claude, OpenAI (Responses, Chat Completions) or Gemini; none for any other. */
export function readProviderEvent(data: unknown): ProviderFact[] {
  const e = rec(data) ?? {};
  const facts: ProviderFact[] = [];
  const type = str(e["type"]);
  if (type === "content_block_start" && rec(e["content_block"])?.["type"] === "text") facts.push({ fact: "text", key: String(e["index"]) });
  if (type === "content_block_delta") {
    const delta = rec(e["delta"]);
    const cites = delta?.["type"] === "citations_delta" ? valid(anthropicCite(rec(delta["citation"]) ?? {})) : [];
    if (cites.length > 0) facts.push({ fact: "cites", key: String(e["index"]), cites });
  }
  const item = rec(e["item"]);
  if ((type === "response.output_item.added" || type === "response.output_item.done") && item?.["type"] === "message") {
    const key = String(e["output_index"]);
    facts.push({ fact: "text", key });
    const phase = str(item["phase"]);
    if (phase !== undefined && phase !== "") facts.push({ fact: "phase", key, phase });
    if (type === "response.output_item.done") {
      let before = 0; // Pi joins the parts into one text
      for (const raw of arr(item["content"])) {
        const part = rec(raw) ?? {};
        const text = str(part["text"]) ?? str(part["refusal"]) ?? "";
        const cites = openaiCites(arr(part["annotations"]), text, before);
        if (cites.length > 0) facts.push({ fact: "cites", key, cites });
        if (part["type"] === "refusal") facts.push({ fact: "refusal", key, text });
        before += text.length;
      }
    }
  }
  const delta = rec(rec(arr(e["choices"])[0])?.["delta"]);
  if (delta !== undefined) {
    const refusal = str(delta["refusal"]);
    if (refusal !== undefined && refusal !== "") facts.push({ fact: "refusal", text: refusal });
    const cites = openaiCites(arr(delta["annotations"]), "", 0);
    if (cites.length > 0) facts.push({ fact: "text", key: "0" }, { fact: "cites", key: "0", cites });
  }
  const candidate = rec(arr(e["candidates"])[0]);
  if (candidate !== undefined) {
    const kinds = arr(rec(candidate["content"])?.["parts"]).map((p) => (str(rec(p)?.["text"]) === undefined ? "other" : rec(p)?.["thought"] === true ? "thought" : "text"));
    const changes = kinds.filter((k, i) => k !== kinds[i - 1]);
    if (changes.length > 0) facts.push({ fact: "parts", kinds: changes });
    const grounding = rec(candidate["groundingMetadata"]);
    const pages = arr(grounding?.["groundingChunks"]).map(googlePage);
    if (pages.length > 0) facts.push({ fact: "pages", pages, supports: arr(grounding?.["groundingSupports"]).flatMap(googleSupport) });
  }
  const reason = str(rec(e["promptFeedback"])?.["blockReason"]);
  if (reason !== undefined && reason !== "" && reason !== "BLOCK_REASON_UNSPECIFIED") {
    const known = Object.hasOwn(BLOCK_REASON, reason) ? BLOCK_REASON[reason] : undefined;
    facts.push({ fact: "blocked", reason: known ?? "other", ...(known === undefined ? { reasonRaw: reason } : {}) });
  }
  return facts;
}

/** The facts of one model call. Texts are counted, because Pi and the provider number the parts of a reply differently. */
export class CallFacts {
  #texts: string[] = [];
  #seen = new Set<string>();
  #lastKind = "";
  #cites = new Map<string, AgCitation[]>();
  #phases = new Map<string, string>();
  #refusals = new Set<string>();
  /** A refusal that Pi drops: Chat Completions sends it apart from the text. */
  refusal = "";
  blocked: Blocked | undefined;
  pages: readonly Page[] = [];
  #supports: { key: string; supports: readonly Support[] } | undefined;

  add(f: ProviderFact): void {
    switch (f.fact) {
      case "text": this.#open(f.key); return;
      case "parts":
        for (const kind of f.kinds) {
          if (kind === "text" && this.#lastKind !== "text") this.#open(String(this.#texts.length));
          this.#lastKind = kind;
        }
        return;
      case "cites": {
        const has = this.#cites.get(f.key);
        if (has === undefined) this.#cites.set(f.key, [...f.cites]);
        else for (const one of f.cites) has.push(one); // in place: there can be thousands, one at a time
        return;
      }
      case "phase": this.#phases.set(f.key, f.phase); return;
      case "refusal":
        if (f.key === undefined) this.refusal += f.text;
        else this.#refusals.add(f.key);
        return;
      case "blocked": this.blocked = { reason: f.reason, ...(f.reasonRaw !== undefined ? { reasonRaw: f.reasonRaw } : {}) }; return;
      case "pages": // Google can repeat the list, longer each time
        if (f.pages.length >= this.pages.length) this.pages = f.pages;
        if (f.supports.length > 0) this.#supports = { key: this.#texts.at(-1) ?? "0", supports: f.supports };
        return;
    }
  }

  #open(key: string): void {
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.#texts.push(key);
  }

  get refused(): boolean {
    return this.refusal !== "" || this.#refusals.size > 0;
  }

  /** What belongs to the text number `n` of the reply. `idOf`: the id of a page. */
  of(n: number, idOf: (page: number) => string): { citations: AgCitation[]; marks: { type?: "refusal"; phase?: string } } {
    const key = this.#texts[n];
    if (key === undefined) return { citations: [], marks: {} };
    const supports = this.#supports?.key === key ? this.#supports.supports : [];
    const offsets = supports.map((s): AgCitation => ({
      kind: "offset", unit: "byte", bounds: "[start,end)", indexFrame: "response", startIndex: s.start, endIndex: s.end, citedText: s.text,
      sourceIds: s.pages.filter((i) => i < this.pages.length).map(idOf), ...(s.scores !== undefined ? { confidenceScores: s.scores } : {}),
    }));
    const phase = this.#phases.get(key);
    return { citations: [...(this.#cites.get(key) ?? []), ...offsets], marks: { ...(this.#refusals.has(key) ? { type: "refusal" as const } : {}), ...(phase !== undefined ? { phase } : {}) } };
  }
}
