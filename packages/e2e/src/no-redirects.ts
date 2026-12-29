/**
 * A capture asks only the address that it names. The frameworks' clients use the global `fetch`; from here on a redirect is an
 * error for every one of them that runs in this process. One that runs in a process of its own goes through the relay
 * (parity/proxy.ts), which has the same rule.
 *
 * This covers a client that uses the global `fetch`, not one that brings an HTTP client of its own. So a new framework's client
 * has to be added to no-redirects.test.ts, where a server sends each of them elsewhere.
 */
export function refuseRedirects(): () => void {
  const own = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => own(input, { ...init, redirect: "error" })) as typeof fetch;
  return () => void (globalThis.fetch = own);
}
