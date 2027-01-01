/**
 * as-url.ts: whether a text is an address. Only here, with `new URL()`, so that every rule reads an address the same way.
 */
/** The text as `URL` reads it. `undefined`: it's no address. */
export function asUrl(text: string, base?: string): URL | undefined {
  try {
    return new URL(text, base);
  } catch {
    return undefined;
  }
}
/** Whether `URL` reads the text as an address. */
export const isAddress = (text: string): boolean => asUrl(text) !== undefined;
