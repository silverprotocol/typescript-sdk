/** The members of a sign-in request that hold an address, by ADK's own types: each is read as one, and it is known
 *  of each whether it goes to a client. One that a later version adds is in neither list, and fails here. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { holdsAddress, snakeKey } from "./auth-objects.js";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
function rootOf(require: NodeJS.Require, name: string): string {
  let dir = dirname(require.resolve(name));
  while (!dir.endsWith(join("node_modules", name))) dir = dirname(dir);
  return dir;
}
const adk = rootOf(createRequire(import.meta.url), "@google/adk");
/** OpenAPI 3.0's, on which ADK's schemes build. That version of the standard is finished, and ADK does not install its types. */
const OPENAPI = ["authorizationUrl", "tokenUrl", "refreshUrl", "openIdConnectUrl"];
const membersOf = (text: string): string[] => [...text.matchAll(/^\s+(\w+)\??: ([^\n;]+);$/gm)].flatMap(([, name = "", type = ""]) => (type === "string" ? [name] : []));
const textOf = (file: string): string => readFileSync(file, "utf8").replaceAll("\r\n", "\n").replace(/^ *\/\*\*[\s\S]*?\*\/ *$/gm, "");
const declared = new Set([...["auth_credential.d.ts", "auth_schemes.d.ts"].flatMap((file) => membersOf(textOf(join(adk, "dist", "types", "auth", file)))), ...OPENAPI]);

const CLEAN = "https://a.example/auth?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A8080&login_hint=me%40mail.example";
const flow = (name: string, address: string): Obj => ({ authScheme: { type: "oauth2", flows: { authorizationCode: { [name]: address, scopes: {} } } } });
const oauth2 = (name: string, address: string): Obj => ({ authScheme: { type: "oauth2", flows: {} }, rawAuthCredential: { authType: "oauth2", oauth2: { [name]: address } } });
const scheme = (name: string, address: string): Obj => ({ authScheme: { type: "openIdConnect", [name]: address } });
const account = (name: string, address: string): Obj => ({ authScheme: { type: "oauth2", flows: {} }, rawAuthCredential: { authType: "serviceAccount", serviceAccount: { serviceAccountCredential: { [name]: address } } } });
const GOES_OUT: { readonly [name: string]: (name: string, address: string) => Obj } = {
  authUri: oauth2, redirectUri: oauth2, tokenUri: account, authorizationUrl: flow, tokenUrl: flow, refreshUrl: flow, openIdConnectUrl: scheme,
  authorizationEndpoint: scheme, tokenEndpoint: scheme, userinfoEndpoint: scheme, revocationEndpoint: scheme,
};
const STAYS: { readonly [name: string]: (name: string, address: string) => Obj } = { authResponseUri: oauth2, authProviderX509CertUrl: account, clientX509CertUrl: account, issuerUrl: scheme };
const asked = (authConfig: Obj): string =>
  JSON.stringify(createAdkNormalizer({ invokeId: "v" }).push({ invocationId: "i", author: "a", longRunningToolIds: ["k"], content: { role: "model", parts: [{ functionCall: { id: "k", name: "adk_request_credential", args: { functionCallId: "c", authConfig } } }] }, actions: { requestedAuthConfigs: { c: authConfig } } }));

describe("the addresses of a sign-in request", () => {
  it("are all known, by the types of the installed ADK", () => {
    expect([...declared].filter((name) => /address|link|href|ur[il]|endpoint/i.test(name) && !/AuthMethod/.test(name)).sort()).toEqual([...Object.keys(GOES_OUT), ...Object.keys(STAYS)].sort());
  });
  it("are read as addresses, in either spelling, and no other member is", () => {
    for (const name of [...Object.keys(GOES_OUT), ...Object.keys(STAYS)]) expect([holdsAddress(name), holdsAddress(snakeKey(name))], name).toEqual([true, true]);
    for (const name of ["description", "scopes", "tokenEndpointAuthMethod", "name", "clientId"]) expect(holdsAddress(name), name).toBe(false);
  });
  it.each(Object.entries(GOES_OUT))("%s goes out as it is", (name, at) => {
    expect(asked(at(name, CLEAN))).toContain(CLEAN);
  });
  it.each(Object.entries(STAYS))("%s doesn't go out", (name, at) => {
    expect(asked(at(name, CLEAN))).not.toContain(CLEAN);
  });
});

it("a long address is read a few times, and not once for each level of the request that holds it", () => {
  const native = globalThis.URL;
  let read = 0;
  globalThis.URL = class extends native {
    constructor(address: string | URL, base?: string | URL) {
      if (String(address).length > 1_000) read++;
      super(address, base);
    }
  };
  try {
    const authUri = `https://h.example/a?state=${"ab%2Fc@d=".repeat(500)}`;
    const args = { functionCallId: "c1", authConfig: { authScheme: { type: "oauth2", flows: {} }, exchangedAuthCredential: { authType: "oauth2", oauth2: { authUri } } } };
    const out = createAdkNormalizer().push({ invocationId: "i", author: "a", longRunningToolIds: ["h1"], content: { role: "model", parts: [{ functionCall: { id: "h1", name: "adk_request_credential", args } }] } });
    expect(out.find((e) => e.type === "hitl.ask")).toMatchObject({ url: authUri });
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(12);
  } finally {
    globalThis.URL = native;
  }
});
