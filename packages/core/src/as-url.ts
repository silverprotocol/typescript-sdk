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
/** The scheme of an address, `https:`. Any other fault than that the text is no address is thrown on: who asks must not take it for a no. */
export function schemeOf(text: string): string | undefined {
  try {
    return new URL(text).protocol;
  } catch (e) {
    if (e instanceof TypeError) return undefined;
    throw e;
  }
}
/** Whether `URL` reads the text as an address. */
export const isAddress = (text: string): boolean => asUrl(text) !== undefined;
