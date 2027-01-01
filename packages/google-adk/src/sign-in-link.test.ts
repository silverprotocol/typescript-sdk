/** A link that a person opens to sign in can carry something of the app's own. Any other address with the same in it doesn't go out. */
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

const LINK = "https://login.example/auth?client_id=x&state=chat-1:me@a.example";
const event = (part: object, more: object = {}) => ({ id: "e", timestamp: 1, invocationId: "i", author: "a", content: { role: "model", parts: [part] }, ...more });
const sent = (...events: object[]): string => {
  const n = createAdkNormalizer({ hostCompletion: true, carryErrorText: true } as Parameters<typeof createAdkNormalizer>[0]);
  return JSON.stringify([...events.flatMap((e) => n.push(e as Parameters<typeof n.push>[0])), ...n.flush()]);
};

describe("an id with a mail address in the `state` of a link", () => {
  const signIn = (oauth2: object) => sent(event({ functionCall: { id: "r", name: "adk_request_credential", args: { functionCallId: "c", authConfig: { authScheme: { type: "oauth2" }, exchangedAuthCredential: { authType: "oauth2", oauth2 } } } } }, { longRunningToolIds: ["r"] }));
  it("stays in the link of a sign-in", () => {
    expect(signIn({ authUri: LINK })).toContain(LINK);
  });
  it("a login in that link goes", () => {
    expect(signIn({ authUri: LINK.replace("https://", "https://me:secret@") })).not.toContain("secret");
  });
  it("goes in the address of a failed result", () => {
    const out = sent(event({ functionCall: { id: "c", name: "t", args: {} } }), event({ functionResponse: { id: "c", name: "t", response: { isError: true, content: [{ type: "resource_link", name: "file", uri: LINK }] } } }));
    expect(out).toContain('"uri":"[removed]"');
    expect(out).not.toContain("me@a.example");
  });
});
