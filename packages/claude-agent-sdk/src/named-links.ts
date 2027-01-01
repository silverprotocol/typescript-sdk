/**
 * named-links.ts: the addresses and the titles that Anthropic's servers name beside an answer, such as those of a cited page
 * or of one that a search found. core reads each of them, and a title only if it is nothing but a link or the address itself.
 */
import { type JsonValue, publicLink, publicTitle } from "@silverprotocol/core";

/** The address of a citation. A value of another kind is left to the check of the whole citation. */
export const namedLink = (link: string): string => (typeof link === "string" ? publicLink(link) : link);
/** The title of a citation, which can be missing. One that repeats its address, `link`, goes out as that does. */
export const namedTitle = (title: string | null | undefined, link?: string | null): string | undefined => {
  if (typeof title !== "string") return title ?? undefined;
  return title === link ? publicLink(title) : publicTitle(title);
};

/** A block of an answer, with every `url` and `title` in it read by core. `around`: the address of the page that holds `v`. */
export function withNamedLinks(v: JsonValue, around?: string): JsonValue {
  if (Array.isArray(v)) return v.map((one) => withNamedLinks(one, around));
  if (typeof v !== "object" || v === null) return v;
  const own = Object.hasOwn(v, "url") ? v["url"] : undefined;
  const link = typeof own === "string" ? own : around;
  const read = (name: string, one: JsonValue): JsonValue => {
    if (typeof one !== "string") return withNamedLinks(one, link);
    return name === "url" ? publicLink(one) : name === "title" ? (namedTitle(one, link) ?? one) : one;
  };
  return Object.fromEntries(Object.entries(v).map(([name, one]) => [name, read(name, one)]));
}
