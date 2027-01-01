import { randomBytes } from "node:crypto";
import { publicNative } from "./public-native.js";
import { describe, expect, it } from "vitest";
import { INVALID_REQUEST_TEXT, publicErrorCode, publicErrorObject, publicErrorText, untilNothingGoes } from "./error-text.js";

const V = "Zq7Fake7739xWvalue"; // no known form
const K = `sk-${"Fake7739abcdef0123".repeat(2)}`;

/** What Node says, produced here: another wording on another version turns the test red. */
async function said(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    return (e as Error).message;
  }
  return "nothing";
}
const url = "http://127.0.0.1:1/v1";
const NODE: Array<[string, () => unknown, string]> = [
  ["Headers.append, line break", () => new Headers().append("authorization", `Bearer ${V}\nx`), `Headers.append: "Bearer ${V}\nx" is an invalid header value.`],
  ["Headers.append, carriage return", () => new Headers().append("a", `${V}\rx`), `Headers.append: "${V}\rx" is an invalid header value.`],
  ["Headers.append, NUL", () => new Headers().append("a", `${V}\0x`), `Headers.append: "${V}\0x" is an invalid header value.`],
  ["Headers.append, quote and line break", () => new Headers().append("a", `x"\n${V}`), `Headers.append: "x"\n${V}" is an invalid header value.`],
  ["Headers.append, as the name", () => new Headers().append(`${V} x`, "v"), `Headers.append: "${V} x" is an invalid header name.`],
  ["Headers.set", () => new Headers().set("authorization", `Bearer ${V}\nx`), `Headers.set: "Bearer ${V}\nx" is an invalid header value.`],
  ["new Headers", () => new Headers({ a: `${V}\nx` }), `Headers.append: "${V}\nx" is an invalid header value.`],
  ["new Request with headers", () => new Request(url, { headers: { a: `${V}\nx` } }), `Headers.append: "${V}\nx" is an invalid header value.`],
  ["fetch with headers", () => fetch(url, { headers: { a: `${V}\nx` } }), `Headers.append: "${V}\nx" is an invalid header value.`],
  ["fetch, user and password", () => fetch(`http://user:${V}@127.0.0.1:1/v1`), `Request cannot be constructed from a URL that includes credentials: http://user:${V}@127.0.0.1:1/v1`],
  ["fetch, only a user", () => fetch(`http://${V}@127.0.0.1:1/v1`), `Request cannot be constructed from a URL that includes credentials: http://${V}@127.0.0.1:1/v1`],
  ["fetch, no URL", () => fetch(`127.0.0.1 1/v1?a=${V}`), `Failed to parse URL from 127.0.0.1 1/v1?a=${V}`],
  ["Response.redirect, no URL", () => Response.redirect(`h ttp://${V}`), `Failed to parse URL from h ttp://${V}`],
  ["fetch, referrer", () => fetch(url, { referrer: `h ttp://${V}` }), `Referrer "h ttp://${V}" is not a valid URL.`],
  ["fetch, method", () => fetch(url, { method: `${V} x` }), `'${V} x' is not a valid HTTP method.`],
];

describe("publicErrorText: Node's own messages", () => {
  it.each(NODE)("%s", async (_, f, wording) => {
    const text = await said(f);
    expect(text).toBe(wording);
    for (const whole of [text, `Connection error.: ${text}`, `400 ${JSON.stringify({ error: { message: text } })}`, JSON.stringify(JSON.stringify({ message: text }))]) {
      expect(publicErrorText(whole)).toBe(INVALID_REQUEST_TEXT);
    }
    // Cut short, it is still known by its beginning. Only the text about a method has none.
    if (!text.startsWith("'")) expect(publicErrorText(`x: ${text.slice(0, text.indexOf(V) + 9)}…`)).not.toContain(V.slice(0, 9));
  });

  it("new URL keeps the address in the error object", async () => {
    let error: unknown;
    try {
      new URL(`127.0.0.1 1/v1?a=${V}`);
    } catch (e) {
      error = e;
    }
    const carried = { name: "TypeError", message: (error as Error).message, ...(error as object) };
    expect(carried).toEqual({ name: "TypeError", message: "Invalid URL", code: "ERR_INVALID_URL", input: `127.0.0.1 1/v1?a=${V}` });
    expect(publicErrorObject(error)).toEqual({ name: "TypeError", message: "Invalid URL", code: "ERR_INVALID_URL" });
    expect(publicErrorText(`failed: ${JSON.stringify(carried)}`)).toBe(INVALID_REQUEST_TEXT);
    expect(publicErrorText(`TypeError: Invalid URL { code: 'ERR_INVALID_URL', input: '${V}' }`)).toBe(INVALID_REQUEST_TEXT);
  });
});

describe("publicErrorText: known forms", () => {
  const cases: Array<[string, string, string]> = [
    ["an address", `connect to https://user:${V}@host.example/v1 failed`, "connect to https://[removed]@host.example/v1 failed"],
    ["an address, only a password", `https://:${V}@host.example`, "https://[removed]@host.example"],
    ["an address, only a user", `https://${V}@host.example/v1`, "https://[removed]@host.example/v1"],
    ["an address, an @ in the password", `https://user:a@${V}@host.example/v1`, "https://[removed]@host.example/v1"],
    ["an address, a slash in the password", `https://user:a/${V}@host.example/v1`, "https://[removed]@host.example/v1"],
    ["another scheme", `postgres://user:${V}@db:5432/x`, "postgres://[removed]@db:5432/x"],
    ["escaped slashes", `{"url":"https:\\/\\/user:${V}@host.example\\/v1"}`, `{"url":"https:\\/\\/[removed]@host.example\\/v1"}`],
    ["an encoded address", `?proxy=http%3A%2F%2Fuser%3A${V}%40host`, "?proxy=http%3A%2F%2F[removed]%40host"],
    ["no scheme", `proxy user:${V}@proxy.example:8080 refused`, "proxy [removed]@proxy.example:8080 refused"],
    ["a token in a link", `GET https://host.example/v1?a=1&access_token=${V}&b=2 failed`, "GET https://host.example/v1?a=1&access_token=[removed]&b=2 failed"],
    ["a key in a link", `https://host.example/v1?key=${V}`, "https://host.example/v1?key=[removed]"],
    ["a signed link", `https://s3.example/f?X-Amz-Credential=${V}&X-Amz-Signature=${V}`, "https://s3.example/f?X-Amz-Credential=[removed]&X-Amz-Signature=[removed]"],
    ["Bearer", `denied: Bearer ${V}, sorry`, "denied: Bearer [removed], sorry"],
    ["Basic", "401 bad key | Basic dXNlcjpwYXNz", "401 bad key | Basic [removed]"],
    ["headers as JSON", `denied: {"host":"h","authorization":"Bearer ${V}","x-api-key":"${V}","accept":"*/*"}`, `denied: {"host":"h","authorization":"[removed]","x-api-key":"[removed]","accept":"*/*"}`],
    ["headers as JSON in JSON", JSON.stringify({ message: JSON.stringify({ authorization: `Bearer ${V}"\nx${V}`, a: 1 }) }), JSON.stringify({ message: JSON.stringify({ authorization: "[removed]", a: 1 }) })],
    ["a value with a quote and a line break", JSON.stringify({ "x-api-key": `a"\n${V}`, a: 1 }), `{"x-api-key":"[removed]","a":1}`],
    ["headers as an object", `{ authorization: 'Bearer ${V}', 'x-goog-api-key': '${V}' }`, "{ authorization: '[removed]', 'x-goog-api-key': '[removed]' }"],
    ["headers as text", `authorization: Bearer ${V}\nx-api-key: ${V}\naccept: */*`, "authorization: Bearer [removed]\nx-api-key: [removed]\naccept: */*"],
    ["Bearer, a line break in the value", `denied: Bearer ${V}\nq7secondhalf. Sorry`, "denied: Bearer [removed] Sorry"],
    ["Bearer, a line break near its start", `denied: Bearer a\n${V} sorry`, "denied: Bearer [removed] sorry"],
    ["Bearer, an escaped line break", `denied: Bearer ${V}\\r\\nsecond\\nthird sorry`, "denied: Bearer [removed] sorry"],
    ["Basic, a line break in the value", `Basic dXNlcjpwYXNz\nd29yZA==, sorry`, "Basic [removed], sorry"],
    ["a header as text, a line break in the value", `x-api-key: ${V}\nsecondhalf\naccept: */*`, "x-api-key: [removed]\naccept: */*"],
    ["authorization as text, a line break in the value", `Authorization: Bearer ${V}\nsecondhalf\nHost: h`, "Authorization: Bearer [removed]\nHost: h"],
    ["headers as text in JSON", `{"message":"sent:\\nauthorization: Bearer ${V}\\nx-api-key: ${V}\\naccept: x"}`, `{"message":"sent:\\nauthorization: Bearer [removed]\\nx-api-key: [removed]\\naccept: x"}`],
    ["Bearer, a long word", "denied for Bearer plainlettersonlykey", "denied for Bearer [removed]"],
    ["a header with a name of its own", `{"x-model-auth":"${V}"} x-model-auth: ${V}`, `{"x-model-auth":"[removed]"} x-model-auth: [removed]`],
    ["a key named as one", "invalid key 0f1e2d3c4b5a69788796a5b4c3d2e1f0", "invalid key [removed]"],
    ["the word twice", `Bearer Bearer ${V}`, "Bearer Bearer [removed]"],
    ["a key right after an escaped line break", `key\\n${K}\\nAKIAFAKE7739ABCDEFGH`, "key\\n[removed]\\n[removed]"],
    ["settings", `client_secret=${V} password: ${V}`, "client_secret=[removed] password: [removed]"],
    ["a value cut short", `{"api_key":"${V}`, `{"api_key":"[removed]"`],
    ["an OpenAI key", `Incorrect API key provided: ${K}. See`, "Incorrect API key provided: [removed]. See"],
    ["a Google key", `key AIza${"Fake7739abc".repeat(3)} not valid`, "key [removed] not valid"],
    ["a Google key of the newer form", `key AQ.Ab8R${"Fake7739-_abc".repeat(4).slice(0, 46)} not valid`, "key [removed] not valid"],
    ["the same in an address", `https://h.test/?k=AQ.Ab8R${"Fake7739-_abc".repeat(4).slice(0, 46)}&a=b`, "https://h.test/?k=[removed]&a=b"],
    ["words that only begin like one", "AQ. Abc, AQ.AbstractQueuedSynchronizer, FAQ.About-our-company-and-its-many-products, AQ.ab8r-not-this-one-either-because-small", "AQ. Abc, AQ.AbstractQueuedSynchronizer, FAQ.About-our-company-and-its-many-products, AQ.ab8r-not-this-one-either-because-small"],
    ["an AWS key id", "The key AKIAFAKE7739ABCDEFGH is not valid", "The key [removed] is not valid"],
    ["a GitHub token", `bad ghp_${"Fake7739abc".repeat(3)}`, "bad [removed]"],
    ["a JWT", "got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJl here", "got [removed] here"],
    ["a private key", `bad key -----BEGIN RSA PRIVATE KEY-----\n${V}\n-----END RSA PRIVATE KEY----- end`, "bad key [removed] end"],
  ];
  it.each(cases)("%s", (_, text, expected) => {
    expect(publicErrorText(text)).toBe(expected);
    expect(publicErrorText(expected)).toBe(expected); // twice is once
    expect(expected).not.toContain(V);
  });
});

describe("publicErrorText: many forms, with other values on each run", () => {
  const letters = (n: number) => randomBytes(n * 4).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, n);
  const H = randomBytes(16).toString("hex");
  const U = `a7${letters(38)}`;
  const B = `a7+/${randomBytes(30).toString("base64")}`;
  const P = "Tr0ub4dor&3";
  const names: string[] = [
    `Authorization: ApiKey ${H}`, `Authorization: Key ${H}`, `Authorization: Bot ${H}`, `authorization: SharedKey acct:${H}`, `Authorization: OAuth ${H}`, `Authorization: Token ${H}`, `Authorization: Unheard ${H}`,
    `Authorization: ${H}`, `authorization : ${H}`, `authorization:\n ${H}`, `"authorization":"ApiKey ${H}"`, `authorization=ApiKey%20${H}`, `authorization: “Bearer ${H}”`, `denied (Authorization: Custom a1 ${H})`,
    `Authorization: AWS4-HMAC-SHA256 Credential=AK/20261227/r/s/aws4_request, SignedHeaders=host, Signature=${H}`, `Authorization: Digest username="u", response="${H}"`,
    `{ authorization: [ 'Bearer ${H}' ] }`, `"authorization":["Bearer ${H}"]`, `"x-api-key":["${H}"]`, `{ 'x-api-key': [ '${H}' ] }`, `"x-api-key":["a","${H}"]`, JSON.stringify(`{"x-api-key":["a", "${H}"],"b":1}`),
    `["authorization","${H}"]`, `rawHeaders: [ 'accept', 'x', 'x-api-key', '${H}', 'host', 'h' ]`, `[('Authorization', 'Bearer ${H}')]`, `(b'authorization', b'Bearer ${H}')`, JSON.stringify(JSON.stringify(["x-api-key", H])),
    `x-api-key,${H}`, `x-api-key ${H}`, `curl -H "x-api-key: ${H}" https://a`, `Ocp-Apim-Subscription-Key: ${H}`, `x-auth-token: ${H}`,
    `X_API_KEY: ${H}`, `OPENAI_API_KEY=${H}`, `ANTHROPIC_AUTH_TOKEN=${H}`, `MY_SECRET="${H}"`, `openaiApiKey: ${H}`, `googleApiKey: "${H}"`, `azure_api_key="${H}"`, `authToken: "${H}"`, `bearer_token=${H}`, `oauth_token=${H}`, `user_password: "x y ${H}"`,
    `aws_secret_access_key = ${B}`, `secretAccessKey: '${B}'`, `AccountKey=${B};EndpointSuffix=x`, `API Key: ${H}`, `passphrase=${H}`, `Server=db;Uid=bob;Pwd=${P};`, `DB_PASSWORD=${P} not accepted`, `<apiKey>${H}</apiKey>`, `<s:Password Type="x">${P}</s:Password>`,
    `Cookie: theme=dark; session=${H}`, `set-cookie: sid=${H}; Path=/`, `https://h.example/x?api-key=${H}&v=1`, `https://h.example/x?my_token=${H}`, `Bearer ${U.slice(0, 20)}\n${U.slice(20)}`,
  ];
  it.each(names.map((text) => [text.replaceAll(H, "<hex>").replaceAll(B, "<base64>").replaceAll(U.slice(0, 20), "<a>").replaceAll(U.slice(20), "<b>"), text]))("%s", (_, text) => {
    const secrets = [H, B, P, U.slice(20)].filter((secret) => text.includes(secret));
    expect(secrets).not.toEqual([]); // control: it is there before
    const out = publicErrorText(text);
    expect(secrets.filter((secret) => out.includes(secret))).toEqual([]);
    expect(publicErrorText(out)).toBe(out);
  });

  it("what stays, because nothing says what it is", () => {
    for (const text of [`https://hooks.example/services/T0/${U}`, `https://bot.example/bot123456:${U}/send`, `unknown caller ${H}`]) expect(publicErrorText(text)).toBe(text);
  });
});

describe("publicErrorText: escaped texts", () => {
  const made = "q8ZkT4vLw2Nx9RbYc7Md5Hs3";
  const forms = [`AIza${"Sy1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU1vW"}`, `sk-ant-api03-${"Ab3dEf7hIj".repeat(4)}`, `ghp_${"a1B2c3D4e5F6g7H8i9J0"}`, `AKIA${"ABCD1234EFGH5678"}`, `eyJ${"hbGciOiJI"}.${"eyJzdWIiOiIx"}.${"c2lnbmF0dXJl"}`];
  const texts: ((v: string) => string)[] = [
    (v) => `https://g.test/v1?key=${v}`, (v) => `https://g.test/v1?access_token=${v}&next=page`, (v) => `{"api_key":"${v}","model":"m-1"}`, (v) => `{"token": "${v}"}`,
    (v) => `Authorization: Bearer ${v}`, (v) => `x-api-key: ${v}, accept: json`, (v) => `client_secret=${v}`, (v) => `cookie: session=${v}`,
  ];
  const once = encodeURIComponent;
  const ways: Record<string, (text: string) => string> = {
    once, twice: (t) => once(once(t)), "in small letters": (t) => once(t).replace(/%[0-9A-F]{2}/g, (c) => c.toLowerCase()), "a plus for a space": (t) => once(t).replaceAll("%20", "+"),
    "in an address": (t) => `GET https://proxy.test/?url=${once(t)}&retry=1 failed with 502`, "in a path": (t) => `https://proxy.test/fetch/${once(t)}/end`,
  };
  it.each(Object.entries(ways))("%s", (_, way) => {
    for (const make of texts) for (const v of [...forms, made]) {
      const text = way(make(v));
      const out = publicErrorText(text);
      expect(out, text).toContain("[removed]");
      expect(decodeURIComponent(decodeURIComponent(out)), text).not.toContain(v.slice(-12));
    }
    for (const v of forms) expect(publicErrorText(way(`the word ${v} stands alone`)), v).not.toContain(v.slice(4, 24));
  });
  it("in the escapes of JSON", () => {
    for (const v of forms) for (const text of [`?key\\u003d${v}`, `a\\x3d${v}`, `a\\u0026${v}`]) expect(publicErrorText(text), text).not.toContain(v.slice(4, 24));
    expect(publicErrorText(`https://g.test/?access_token\\u003d${made}\\u0026b=1`)).toBe("https://g.test/?access_token\\u003d[removed]\\u0026b=1");
  });
  it("only the value goes, with what is escaped more often inside it", () => {
    expect(publicErrorText(once(`https://g.test/v1?access_token=${made}&next=page`))).toBe(`${once("https://g.test/v1?access_token=")}[removed]${once("&next=page")}`);
    expect(publicErrorText(once(`https://g.test/v1?key=${once(`${made}&${made}`)}&next=page`))).toBe(`${once("https://g.test/v1?key=")}[removed]${once("&next=page")}`);
    expect(publicErrorText(once(`{"apiKey":"${made}","model":"m-1"}`))).toBe(once('{"apiKey":"X","model":"m-1"}').replace("X", "[removed]"));
    expect(publicErrorText(once("password=hunter2&user=bob"))).toBe("password%3D[removed]%26user%3Dbob");
  });
  it.each([
    "https://docs.test/errors?next=%2Fv1%2Fmodels%3Flimit%3D20%26page%3Dabc", "Invalid%20token%3A%20expected%20a%20string", "%7B%22token%22%3A%22word%22%2C%22max_tokens%22%3A8192%7D",
    "https://g.test/?q=api%20key%20not%20valid", "password%3A%20must%20be%20at%20least%208%20characters", "authorization%3A%20required", "?code%3D404%26reason%3Dgone", "100%25 of the tokens", "%E2%9C%93 done",
  ])("stays: %s", (text) => {
    expect(publicErrorText(text)).toBe(text);
  });
});

describe("publicErrorText: what a simpler rule would leave", () => {
  const simple: Array<[string, string, (text: string) => string]> = [
    ["the end of a value is the last closing phrase, not the first quote", `Headers.append: "a"\n${V}" is an invalid header value.`, (t) => t.replace(/Headers\.append: "[^"]*"/, "")],
    ["Node's text can stand anywhere", `Connection error.: Failed to parse URL from x ${V}`, (t) => (t.startsWith("Failed to parse URL from") ? "" : t)],
    ["Node has more than two such texts", `Referrer "h ttp://${V}" is not a valid URL.`, (t) => (/invalid header value|includes credentials/.test(t) ? "" : t)],
    ["a value goes on after a line break", `Bearer abc123def456\n${V}`, (t) => t.replace(/Bearer \S+/, "Bearer [removed]")],
    ["a value in quotes can hold a quote", JSON.stringify({ "x-api-key": `a"\n${V}` }), (t) => t.replace(/"x-api-key":"[^"]*"/, "")],
  ];
  it.each(simple)("%s", (_, text, rule) => {
    expect(rule(text)).toContain(V);
    expect(publicErrorText(text)).not.toContain(V);
  });
});

describe("publicErrorCode", () => {
  it("lets a code through, and nothing else", () => {
    for (const code of ["rate_limit_exceeded", "ERR_INVALID_URL", "InvalidEvent", "429", "a.b:c-d", "x".repeat(64)]) expect(publicErrorCode(code)).toBe(code);
    for (const code of ["", "two words", "x".repeat(65), K, "AKIAFAKE7739ABCDEFGH", "a/b", "a\n", 429, null, undefined, {}, ["a"]]) expect(publicErrorCode(code)).toBeUndefined();
  });
});

describe("publicErrorObject", () => {
  it("keeps the message and the short facts, and nothing else", () => {
    const error = Object.assign(new Error(`denied: Bearer ${V}`, { cause: new Error(V) }), {
      code: "invalid_api_key", type: "auth", status: 401, param: null, request_id: "req_1", headers: { authorization: V }, body: V, input: V, url: V, error: { message: V }, errors: [V], later: V,
    });
    const facts = { name: "Error", code: "invalid_api_key", type: "auth", status: 401, request_id: "req_1" };
    expect(publicErrorObject(error)).toEqual({ ...facts, message: "denied: Bearer [removed]" });
    expect(publicErrorObject(error, { message: false })).toEqual(facts);
    expect(publicErrorObject("text", { message: false })).toEqual({});
  });

  it("a value planted in any member stays behind, unless it is a fact without a known form", () => {
    const members = ["stack", "cause", "headers", "body", "data", "url", "input", "error", "errors", "response", "request", "config", "details", "metadata", "__proto__", "toString", "Message", "code2"];
    const shapes: unknown[] = [V, [V], { a: V }, { a: { b: [V] } }, { message: V }];
    for (const member of members) for (const shape of shapes) {
      const error = Object.defineProperty({ message: "m", code: 1 }, member, { value: shape, enumerable: true });
      expect(publicErrorObject(error), member).toEqual({ message: "m", code: 1 });
    }
    for (const member of ["name", "message", "code", "type", "param", "request_id", "requestId"]) {
      for (const shape of shapes.slice(1)) expect(publicErrorObject({ [member]: shape }), member).toEqual({});
      expect(publicErrorObject({ [member]: `Bearer ${V}` })).toEqual({ [member]: "Bearer [removed]" });
      expect(JSON.stringify(publicErrorObject({ [member]: V }))).toContain(V); // control: the search finds what goes out
    }
    for (const status of ["401", `Bearer ${V}`, V, [401], { a: V }]) expect(publicErrorObject({ status })).toEqual({});
    expect(publicErrorObject({ code: "x".repeat(201), status: Number.NaN, type: true, message: "y".repeat(20_000) })).toEqual({ message: "y".repeat(10_000) });
  });

  it("reads each member once, and never throws", () => {
    let reads = 0;
    const counted = Object.defineProperty({}, "message", { get: () => (reads++ === 0 ? "first" : V) });
    expect(publicErrorObject(counted)).toEqual({ message: "first" });
    expect(reads).toBe(1);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(publicErrorObject(proxy)).toEqual({});
    expect(publicErrorObject(Object.defineProperty({ code: "c" }, "message", { get: () => { throw new Error(V); } }))).toEqual({ code: "c" });
    for (const v of [undefined, null, 1, Symbol("s"), []]) expect(publicErrorObject(v)).toEqual({});
    expect(publicErrorObject(`Bearer ${V}`)).toEqual({ message: "Bearer [removed]" });
  });
});

describe("publicErrorText: ordinary reasons stay as they are", () => {
  it.each([
    'Rate limit reached for gpt-x in organization org-abc on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2s.',
    "You exceeded your current quota, please check your plan and billing details.",
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 130500 tokens.",
    "The model `gpt-zz` does not exist or you do not have access to it.",
    "Incorrect API key provided: sk-FAKE*********0123. You can find your API key at https://platform.openai.com/account/api-keys.",
    "Overloaded",
    "prompt is too long: 210000 tokens > 200000 maximum",
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "tools.0.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12 (https://json-schema.org/draft/2020-12).",
    "Connection error.",
    '429: {"message":"You exceeded your current quota","type":"insufficient_quota","param":null,"code":"insufficient_quota"}',
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_011CSHoEeqs5C35K2UUqR7Fy"}',
    "Invalid URL",
    "fetch failed",
    "connect ECONNREFUSED 127.0.0.1:8080",
    "Invalid token: expected a string",
    "Missing bearer authentication in header. Basic authentication is not supported.",
    "Use Bearer authentication\nPlease try again",
    "The password is wrong. Contact bob@example.com or see https://example.com/help?topic=keys#tokens",
    "https://example.com/users/bob@example.com not found",
    "Cannot convert argument to a ByteString because the character at index 12 has a value of 8221 which is greater than 255.",
    "Invalid character in header content [\"authorization\"]",
    "max_tokens: 100000 is more than the allowed 8192",
    "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON",
    "Tool risk-assessment-2026-01-long-name failed: exit code 1",
    "Unknown parameter: tool_choice.disable_parallel_tool_use",
    "The token count (130512) exceeds the limit",
    "invalid_request_error: max_tokens: 9999999 > 64000",
    "getaddrinfo ENOTFOUND api.example.com",
    "Bearer authentication required",
    "The key 'location' is required",
    "missing key: user_id",
    "password: must be at least 8 characters",
    "secret: field is required",
    "https://docs.example.com/errors#rate-limit?code=429",
    "cookie: disabled",
    "credentials: none",
    "expected one of \"password\", \"api_key\", \"token\", \"oauth\"",
    "at 12:30:45 by bob@host.example",
    "session token expired after 3600s",
    "Error id 0f1e2d3c4b5a69788796a5b4c3d2e1f0, request req_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    "image registry.example/app:1.2.3@sha256:0123456789abcdef not found",
    "",
  ])("%s", (text) => {
    expect(publicErrorText(text)).toBe(text);
  });
});

describe("publicErrorText: an address without a login stays byte for byte, also beside a mail address", () => {
  it.each([
    "https://[::1]:8080/x?u=me@b.example",
    "https://a.example/auth?client_id=x&redirect_uri=http://localhost:8080&login_hint=me@mail.example",
    "https://a.example/auth?audience=https://api.example.com&state=a@b",
    "https://a.example/auth?redirect_uri=myapp://callback&login_hint=me@b.example",
    "https://a.example/auth?state=https%3A%2F%2Fb.example%7Cme%40c.example",
    "https://a.example/auth?state=r%3Dhttps%3A%2F%2Fb.example%26u%3Dme%40c.example",
    "https://a.example/@scope/pkg",
    "http://localhost:8080: me@b.example",
    "https://[::1]: me@b.example",
    "at https://a.example:12:5 (me@b.example)",
    "mail me@b.example or see https://a.example/x",
    "git@github.com:org/repo.git",
    "from:src@/components",
    "users_pk_created_at_2024_01",
    "GCP_ASIANORTHEAST2_ZONE",
  ])("%s", (address) => {
    for (const text of [address, `Error: ${address} failed`, JSON.stringify({ url: address })]) expect(publicErrorText(text)).toBe(text);
    expect(publicNative({ a: address }, { carryErrorText: true })).toEqual({ a: address });
  });
});

describe("publicErrorText: any text, quickly", () => {
  it("never throws, on what is no text either", () => {
    for (const v of [undefined, null, 1, {}, Symbol("s"), 10n]) expect(publicErrorText(v as unknown as string)).toBe("");
  });

  it("four times the text takes about four times as long, whatever is in it", () => {
    const pieces = ["%3D", "%26", "token%3D", "token%253D", "?key%3D", "%25", "token%20%3A%20", "%3Fkey%3Da", "a", " ", "\n", "://", "://a:b/", "a:", "a@", "\\", '\\"', '"token":"', "token", "token ", "token=", "Bearer ", "Bearer a1", "authorization:", "authorization: a ", "authorization: a1b2c3d4e, b=c1d2e3f4", "-----BEGIN PRIVATE KEY-----", "input ", "key ", "key: ", "a-auth", "Headers.a: ", "eyJ", "eyJaaaaa.", "sk-", "sk-a", "%3A%2F%2F", "%", "x-", "x-api-", "cookie: a=b;", "pwd=", "'token','", "\"token\":[\"a\",", '\\"token\\":[\\"a\\",', "<token>", "<token ", "?key=", "a-", "\ud800"];
    const time = (text: string): number => {
      const start = performance.now();
      publicErrorText(text);
      return performance.now() - start;
    };
    // Both lengths in each round, so that a busy machine slows both. Growth with the square would be 16.
    const slow = pieces.filter((piece) => {
      const short = piece.repeat(Math.ceil(50_000 / piece.length));
      const long = short.repeat(4);
      for (let round = 0; round < 12; round++) {
        const base = time(short);
        const took = time(long);
        if (took < 50 || took < base * 9) return false;
      }
      return true;
    });
    expect(slow).toEqual([]);
  }, 240_000);
});

describe("publicErrorText: a text with colour signs", () => {
  const KEY = `sk-proj-${"a1B2".repeat(12)}`;
  const signs = ["\x1b[31m", "\x1b[1;31m", "\x1b[0m\x1b[33m", "\\u001b[31m", "\\x1b[31m", "\\033[31m", "\\e[31m"];
  it.each(signs)("hides no key: %j", (on) => {
    const off = "\x1b[0m";
    for (const [text, clean] of [
      [`${on}${KEY}${off}`, "[removed]"],
      [`Error${on}${KEY}${off} was refused`, "Error [removed] was refused"],
      [`key=${on}${KEY}${off}`, "key=[removed]"],
      [`${on}password${off}=${on}hunter2${off}`, "password=[removed]"],
      [`Authorization: Bearer ${on}abc123def456ghi789${off}`, "Authorization: Bearer [removed]"],
      [`failed with ${on}Bearer${off} ${on}abc123def456ghi789${off}`, "failed with Bearer [removed]"],
      [`${on}sk-${off}${KEY.slice(3)}`, "[removed]"],
    ] as const) expect(publicErrorText(text), text).toBe(clean);
  });
  it.each(signs)("hides none that it stands in the middle of: %j", (on) => {
    const off = "\x1b[0m";
    const known = [KEY, `ghp_${"A1b2".repeat(9)}`, `github_pat_${"A1b2".repeat(9)}`, `AKIA${"ABCD2345".repeat(2)}`, `AIza${"Sy1-".repeat(8)}`, `eyJ${"a1B2".repeat(6)}.eyJ${"c3D4".repeat(6)}.${"e5F6".repeat(6)}`];
    for (const key of known) for (const at of [2, 4, 12, key.length - 3]) {
      const split = `${key.slice(0, at)}${on}${key.slice(at)}`;
      expect(publicErrorText(split), split).toBe("[removed]");
      expect(publicErrorText(`no: ${split}${off}, sorry`), split).toBe("no: [removed], sorry");
      expect(publicErrorText(`Error${on}${split}${off} was refused`), split).toBe("Error [removed] was refused");
      if (at < 14) expect(publicErrorText(`match: ${on}${key.slice(0, at)}${off}${key.slice(at, 14)}${on}${key.slice(14)}`), split).toBe("match: [removed]");
    }
    for (const at of [1, 9]) expect(publicErrorText(`password=${"hunter2hunter2".slice(0, at)}${on}${"hunter2hunter2".slice(at)}`)).toBe("password=[removed]");
    expect(publicErrorText(`unknown key${on}7f3a7f3a7f3a7f3a7f3a7f3a7f3a`)).toBe("unknown key [removed]");
    expect(publicErrorText(`Error${on}Bearer abc123def456ghi789`)).toBe("Error Bearer [removed]");
  });
  it("without a key it comes back as it is, colours and all", () => {
    for (const on of signs) expect(publicErrorText(`${on}Error:\x1b[0m the file is gone, 100 % \\e[ x`)).toBe(`${on}Error:\x1b[0m the file is gone, 100 % \\e[ x`);
  });
  it("a long text of signs takes no longer than its length asks for", () => {
    for (const unit of ["\x1b[31m", "\x1b[", "\\", "\\u001b[", "\x1b[0;", "a\x1b[0m"]) {
      const time = (n: number): number => { const text = unit.repeat(n); const from = performance.now(); publicErrorText(text); return performance.now() - from; };
      time(1_000);
      expect(time(100_000), unit).toBeLessThan(20_000);
    }
    // Signs inside of signs: taking one out makes the next.
    const nested = `${"\x1b[".repeat(50_000)}${"0m".repeat(50_000)}`;
    const from = performance.now();
    expect(publicErrorText(nested)).toBe("[removed]"); // no end in sight, and no program writes that
    expect(performance.now() - from).toBeLessThan(20_000);
  });
  it("a text whose reading comes to no rest stays behind whole", () => {
    let readings = 0;
    expect(untilNothingGoes("a", (text) => (readings++, `${text}a`))).toBe("[removed]");
    expect(readings).toBeLessThan(10);
    expect(untilNothingGoes("aaa", (text) => text.replace("a", ""))).toBe("");
    readings = 0;
    expect(untilNothingGoes("a", (text) => (readings++, text))).toBe("a");
    expect(readings).toBe(1);
  });
});

describe("each kind of secret is found when nothing else in the text looks like one", () => {
  // The cleaner first looks which words a text has, and tries only the patterns that need them.
  const long = ["4f9Kd7Qw2Zx8", "Lm3Vb6Np1Rt5"].join("");
  it.each(["authorization", "Cookie", "token", "api_key", "client_secret", "password", "PASSWD", "passphrase", "pwd", "credential", "x-auth"])("a setting: %s", (name) => {
    for (const text of [`${name}: a=${long}`, `{"${name}":"${long}"}`, `{'${name}':'${long}'}`]) expect(publicErrorText(text)).not.toContain(long);
  });
  it.each(["passphrase", "pwd", "passwd"])("a setting with a short value: %s", (name) => {
    expect(publicErrorText(`${name}=hunter`)).toBe(`${name}=[removed]`);
  });
  it.each(["sig", "code", "auth", "jwt", "X-Amz-Signature", "X-Goog-Signature"])("a link's %s", (name) => {
    for (const before of ["?", "&", "#", ";"]) expect(publicErrorText(`at /a${before}${name}=${long}`)).not.toContain(long);
    for (const text of [`at /a%3F${name}%3D${long}`, `at /a?${name}\\u003d${long}`]) expect(publicErrorText(text)).not.toContain(long);
  });
  it.each([["pwd", "%3D"], ["pwd", "\\u003d"], ["pwd", "\\u003a"]])("a setting that is escaped: %s%s", (name, sign) => {
    expect(publicErrorText(`${name}${sign}${long}`)).not.toContain(long);
  });
  it.each([["ASIA", long.toUpperCase()], ["AKIA", long.toUpperCase()], ["AIza", long], ["AQ.Ab", long], ["ya29.", long], ["1//0", long], ["SG.", `${long}.${long}`], ["sk-", long], ["hf_", long]])("a key that says what it is: %s", (start, rest) => {
    for (const before of ["", "a_"]) expect(publicErrorText(`no access with ${before}${start}${rest}`)).not.toContain(rest);
  });
});

it.each(["\n", "\r\n", "\n\n"])("two settings on two lines stay on two lines", (between) => {
  const [a, b] = [["4f9Kd7Qw", "2Zx8Lm3V"].join(""), ["b6Np1Rt5", "Yc8Hj2Ws"].join("")];
  expect(publicErrorText(`password: ${a}${between}api_key: ${b}`)).toBe(`password: [removed]${between}api_key: [removed]`);
});

it("a text that comes back changed has the mark in it, or is the fixed sentence", () => {
  const key = ["4f9Kd7Qw2Zx8", "Lm3Vb6Np1Rt5"].join("");
  const pieces = [
    ...["authorization: ", "Cookie: a=", "token=", '"api_key":"', "password: ", "Bearer ", "?sig=", "%3Fcode%3D", "sk-", "eyJ", "AKIA", "x-api-key: "],
    ...["https://", "me:", "@a.example/", "@tcp(h:3306)", "%3A%2F%2F", "%40", "postgres://u:", "/n?a=1"],
    ...["\u001b[31m", "\\u001b[0m", "\n", "\r\n", " ", '"', "'", "\\", ",", "&", "#", "<", ">", "[removed]", "word", "12:30", key, `${key}.${key}`],
    ...["Headers.append: \"", '" is an invalid header value.', "URL that includes credentials", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"],
  ];
  // The same numbers in each run.
  let state = 7;
  const next = (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  let changed = 0;
  const without: string[] = [];
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join("");
    const read = publicErrorText(text);
    if (read === text) continue;
    changed++;
    if (!read.includes("[removed]") && read !== INVALID_REQUEST_TEXT) without.push(text);
  }
  expect(without).toEqual([]);
  expect(changed).toBeGreaterThan(5_000);
});

it.each([
  ["-authorization: hunter", "-authorization: [removed]"],
  ["jwtoken=abcdefg1", "jwtoken=[removed]"],
  ["basicookie: a=b\n", "basicookie: [removed]\n"],
])("a name that begins within another word is found in a long text as in a short one: %s", (words, read) => {
  for (const length of [9_999, 10_000, 10_001]) {
    const rest = " z".repeat(length).slice(0, length - words.length);
    expect(publicErrorText(words + rest)).toBe(read + rest);
  }
});
