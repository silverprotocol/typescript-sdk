/**
 * The pages and files that OpenAI, a model or a tool names beside an answer. How an address and a title are read is core's: here stands only
 * where they are.
 */
import { isLink, type JsonValue, publicLink } from "@silverprotocol/core";

const isObject = (v: JsonValue): v is { [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);
/** The text of the member `name`: read as an address if it is one, by its name or as a whole. */
const cleanMember = (name: string, text: string): string => (isLink(text, name) ? publicLink(text) : text);

/** What an app has noted of a file, with each text in it read like that. */
function withCleanMembers(v: JsonValue, name = ""): JsonValue {
  if (typeof v === "string") return cleanMember(name, v);
  if (Array.isArray(v)) return v.map((one) => withCleanMembers(one, name));
  return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, one]) => [k, withCleanMembers(one, k)])) : v;
}

/** What names one page or file, without a login or a known key in its address. Chat Completions nests it in a citation,
 *  and a found file has the app's notes in `attributes`. */
export function withCleanLink(v: JsonValue): JsonValue {
  if (!isObject(v)) return v;
  const out = { ...v };
  for (const name of ["url", "title", "filename", "name"]) {
    const one = v[name];
    // A page without a title often has its address there: then both read the same.
    if (typeof one === "string") out[name] = one === v.url ? publicLink(one) : cleanMember(name, one);
  }
  if (out.url_citation !== undefined) out.url_citation = withCleanLink(out.url_citation);
  if (out.attributes !== undefined) out.attributes = withCleanMembers(out.attributes);
  return out;
}
