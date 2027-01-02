/** What a program looks something up by stays whole in the setup of a sign-in. */
import { expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

const event = (parts: unknown[], more: object = {}) => ({ id: "1", invocationId: "i", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
const setUp = (credentialKey: string, clientId: string, scopes: { [name: string]: string }) => ({
  authScheme: { type: "oauth2", flows: { authorizationCode: { authorizationUrl: "https://a.example/authorize", tokenUrl: "https://a.example/token", scopes } } },
  rawAuthCredential: { authType: "oauth2", oauth2: { clientId } },
  exchangedAuthCredential: { authType: "oauth2", oauth2: { clientId, authUri: "https://a.example/authorize?client_id=c" } },
  credentialKey,
});
const questions = (authConfig: object): unknown[] =>
  [
    event([{ functionCall: { id: "r", name: "adk_request_credential", args: { functionCallId: "c", authConfig } } }], { longRunningToolIds: ["r"] }),
    event([{ functionCall: { id: "c", name: "open", args: {} } }], { actions: { requestedAuthConfigs: { c: authConfig } } }),
  ].map((one) => {
    const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
    return [one, { type: "__host_complete__" }].flatMap((native) => n.push(native as never)).find((e) => e.type === "hitl.ask");
  });

it("the id of a stored sign-in, the client's id and the names of permissions stay whole", () => {
  const scopes = { "api_key:write_all": "Write", "token:refresh_all": "Stay signed in", "https://www.googleapis.com/auth/calendar.readonly": "Read your calendar" };
  for (const credentialKey of ["credential:0123456789abcdef", "adk_oauth_credential:wf_auth:wf_oauth@1/read_mail@1", "adk_oauth2_0123abcdef"]) {
    const config = setUp(credentialKey, "api_key:abcdef123456", scopes);
    for (const question of questions(config)) {
      expect(question).toMatchObject({ authConfig: { scopes: Object.keys(scopes) }, metadata: { authConfig: { credentialKey, rawAuthCredential: { oauth2: { clientId: "api_key:abcdef123456" } }, authScheme: config.authScheme } } });
    }
  }
});
