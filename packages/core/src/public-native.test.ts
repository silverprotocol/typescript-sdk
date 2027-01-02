import { describe, expect, it } from "vitest";
import { type JsonValue } from "./agjson.js";
import { REQUEST_FAILED, RESULT_UNKNOWN, TOOL_FAILED } from "./failure.js";
import { isSealed, publicData, publicFile, publicNames, publicNative, publicValues, readLimit } from "./public-native.js";

const KEY = "Fake7739";
const WHY = "the lantern is out";
const closed = (v: unknown): JsonValue => publicNative(v, { carryErrorText: false });
const open = (v: unknown): JsonValue => publicNative(v, { carryErrorText: true });
const failure = (more: object = {}) => ({ message: `${WHY}: Bearer ${KEY}abcdefgh1`, code: "e_1", type: "server", status: 500, headers: { a: KEY }, detail: KEY, ...more });

describe("publicNative: an error in it, whatever its place", () => {
  const FORMS: [string, unknown][] = [
    ["error, an object", { error: failure() }],
    ["error, a text", { error: WHY }],
    ["errors, a list", { errors: [WHY, failure()] }],
    ["err, an Error", { err: Object.assign(new Error(WHY), { headers: { a: KEY } }) }],
    ["an Error by itself", Object.assign(new Error(WHY), { body: KEY })],
    ["an Error without a message", { name: "APIError", body: { detail: WHY } }],
    ["an exception, deep", { a: [{ x: { name: "BadError", message: WHY, cause: { message: WHY } } }] }],
    ["a JSON copy of an Error", { x: { name: "Error", message: WHY, stack: KEY } }],
    ["type error", { type: "error", message: WHY }],
    ["lastError", { lastError: failure() }],
    ["last_error", { last_error: failure() }],
    ["cause, an object with a message", { cause: { message: WHY, body: KEY } }],
    ["type response.failed", { type: "response.failed", message: WHY }],
    ["level error", { level: "error", message: WHY }],
    ["success false", { success: false, reason: WHY }],
    ["error below parameters", { parameters: { error: `${WHY} ${KEY}`.replace(KEY, "") } }],
    ["error below properties, an object", { properties: { a: { lastError: { message: WHY, detail: KEY } } } }],
    ["errors below a schema", { input_schema: { errors: [WHY, WHY] } }],
    ["a sentence in param", { error: { message: "x y", param: WHY } }],
    ["final_error", { final_error: WHY }],
    ["error_code that is a sentence", { error_code: WHY }],
    ["error_message", { error_message: WHY }],
    ["errorMessage", { errorMessage: WHY }],
    ["errorText", { errorText: WHY }],
    ["error_description", { error_description: WHY }],
    ["failure_reason", { failure_reason: WHY }],
    ["failureReason", { failureReason: WHY }],
    ["exception", { exception: WHY }],
    ["details beside a failed status", { status: "failed", details: WHY }],
    ["status_message beside a failed state", { state: "error", status_message: WHY }],
    ["message beside is_error", { is_error: true, message: WHY }],
    ["status_details", { status_details: { type: "failed", error: failure() } }],
    ["incomplete_details", { incomplete_details: { reason: WHY } }],
    ["an error in an error", { error: { error: failure() } }],
  ];
  it.each(FORMS)("%s", (_, native) => {
    const without = JSON.stringify(closed({ type: "later", keep: "K", native }));
    expect(without).not.toMatch(/lantern|Fake7739/);
    expect(without).toContain('"keep":"K"');
    const withWords = JSON.stringify(open({ type: "later", native }));
    expect(withWords).not.toContain(KEY);
  });
  it("its words are the fixed text, or its own", () => {
    expect(closed({ error: failure() })).toEqual({ error: { message: REQUEST_FAILED, code: "e_1", type: "server", status: 500 } });
    expect(open({ error: failure() })).toEqual({ error: { message: `${WHY}: Bearer [removed]`, code: "e_1", type: "server", status: 500 } });
    expect(open({ lastError: WHY, status: "failed", details: WHY })).toEqual({ lastError: WHY, status: "failed", details: WHY });
  });
  it("what is only a code stays", () => {
    const native = { status: "failed", code: "rate_limit_exceeded", error: "rate_limit_exceeded", reason: "rate_limit_exceeded", error_type: "overloaded_error", errors: 3, errorCount: 2, error_name: "BadError", stop: { error: null }, incomplete_details: { reason: "max_output_tokens" }, error_code: "E12", onError: "continue", isError: false };
    expect(closed(native)).toEqual(native);
  });
  it("the package can say an error its own way", () => {
    const ownError = (e: JsonValue): JsonValue | undefined => (typeof e === "object" && e !== null && "status" in e ? `not found (${JSON.stringify(e["status"])})` : undefined);
    expect(publicNative({ error: { message: WHY, status: 404 }, errors: ["x y", null] }, { carryErrorText: false, ownError })).toEqual({ error: "not found (404)", errors: [REQUEST_FAILED, null] });
  });
  it("one word stays only where something says that it is a code", () => {
    const word = "zebra-lantern";
    const gone = { error: word, errors: [word], last_error: { message: word }, errorMessage: word, failure_reason: word, status: "failed", reason: word };
    expect(JSON.stringify(closed(gone))).not.toContain(word);
    expect(open(gone)).toEqual(gone);
    const kept = { error: { message: "quota", code: "quota", param: "tools[0].name", type: "limit" }, error_code: word, errorName: word, onError: word, errorHandling: word };
    expect(closed(kept)).toEqual(kept);
  });
  it("a fixed text that stands there already stays, and an error without words gets one", () => {
    expect(closed({ error: { message: TOOL_FAILED }, errorText: TOOL_FAILED })).toEqual({ error: { message: TOOL_FAILED }, errorText: TOOL_FAILED });
    expect(closed({ errorText: RESULT_UNKNOWN })).toEqual({ errorText: RESULT_UNKNOWN });
    expect(closed({ error: { detail: WHY, code: "E9" } })).toEqual({ error: { code: "E9", message: REQUEST_FAILED } });
  });
  it("a member the package names stays with the error, cleaned", () => {
    const native = { error: { message: WHY, notice: { why: `see Bearer ${KEY}abcdefgh1`, n: 1 } } };
    expect(publicNative(native, { carryErrorText: false, keepInErrors: ["notice"] })).toEqual({ error: { message: REQUEST_FAILED, notice: { why: "see Bearer [removed]", n: 1 } } });
  });
});

describe("publicNative: a member named for a credential", () => {
  const MEMBERS: object[] = [
    ...["authorization", "Authorization", "Proxy-Authorization", "api_key", "apiKey", "x-api-key", "x-goog-api-key", "access_token", "accessToken", "refresh_token", "idToken", "auth_token", "bearerToken", "session_token",
      "client_secret", "secretKey", "secret_access_key", "private_key", "password", "passwd", "Cookie", "OPENAI_API_KEY", "openaiApiKey", "requestAPIKey", "db_password", "Ocp-Apim-Subscription-Key", "ANTHROPIC_AUTH_TOKEN"].map((name) => ({ [name]: KEY })),
    { authorization: { scheme: "bearer", value: KEY } }, { apiKey: { value: KEY } }, { password: { a: [KEY] } }, { headers: [{ name: "db_password", value: { v: KEY } }] },
    { token: `${KEY}0123456789abcdef0123` }, { secret: `${KEY}0123456789abcdef0123` }, ...["auth", "credential", "credentials", "bearer"].map((name) => ({ [name]: `${KEY}0123456789abcdef0123` })),
    { line: `data: {"error":{"message":"denied: sk-proj-${KEY}abcdefghijklmnop"}}` }, { line: `data: x-api-key: ${KEY}abcdefgh1` },
    { url: `https://h.example/?q=sk-proj-${KEY}abcdefghijklmnop&b=1` }, { url: `https://h.example/sk-proj-${KEY}abcdefghijklmnop/a` }, { url: `https://h.example/?jwt=eyJhbGciOiJ.${KEY}abc.abc` }, { url: `https://h.example/?key=AIza${KEY}abcdefghijklmnopqrst` },
    { url: `https://h.example/?token=sk-proj-${KEY}abcdefghijklmnop` }, { url: `https://h.example/#access_token=${KEY}` }, { "set-cookie": [KEY] }, { nested: [{ headers: { authorization: KEY } }] }, { headers: [["accept", "x"], ["x-api-key", KEY]] }, { rawHeaders: ["accept", "x", "x-api-key", KEY] },
    { headers: [{ name: "authorization", value: KEY }] }, { headers: [{ key: "x-api-key", value: [KEY] }] }, { url: `https://bob:${KEY}@h.example/x` }, { url: `https://h.example/x?a=1&api_key=${KEY}&b=2` },
    { note: `data:text/plain,sk-proj-${KEY}abcdefghijklmnop` }, { note: `data:text/plain;base64,sk-proj-${KEY}abcdefghijklmnop` }, { note: `data:application/json,{"apiKey":"${KEY}abcdef"}` },
    { url: `https://h.example/x?token=${KEY}&b=1` }, { url: `https://h.example/#token=${KEY}` }, { parameters: { apiKey: KEY, path: "a" } }, { inputSchema: { properties: { password: KEY } } },
    ...["signature", "thoughtSignature", "thought_signature", "encrypted_content", "encrypted_stdout", "encryptedIndex", "redactedThinking"].flatMap((name) => [`sk-proj-${KEY}abcdefghijklmnop`, `AIza${KEY}abcdefghijklmnop`].flatMap((key) => ["", "=", "==", "==="].map((end) => ({ part: { [name]: key + end } })))),
    // A name that only looks like a sealed one, a sealed one with words in it, and a password that somebody encrypted.
    ...["encrypted", "encryptedly", "my_encrypted_content", "Encrypted_content2", "encrypted_token", "encryptedSecret"].map((name) => ({ [name]: `gAAA/sk-proj-${KEY}abcdefghijklmnop` })), { encrypted_note: `not one: Bearer ${KEY}abcdefgh1` }, { encrypted_password: `gAAA${KEY}` }, { encryptedApiKey: `gAAA${KEY}` },
    { data: `authorization: ${KEY}abcdefgh1` }, { signature: `not one: Bearer ${KEY}abcdefgh1` },
    { note: `sent authorization: ${KEY}abcdefgh1` }, { body: JSON.stringify({ apiKey: KEY }) },
  ];
  it.each(MEMBERS.map((m) => [JSON.stringify(m).replaceAll(KEY, "…"), m]))("%s", (_, member) => {
    for (const f of [open, closed]) {
      const out = JSON.stringify(f({ type: "later", keep: "K", ...member }));
      expect(out).not.toContain(KEY);
      expect(out).toContain('"keep":"K"');
    }
  });
});

describe("publicNative: what stays as it is", () => {
  const schema = { type: "object", properties: { password: { type: "string" }, api_key: "string", error: { type: "string", description: "What went wrong, in words" }, errorMessage: "text" }, required: ["password", "api_key"] };
  it.each<[string, unknown]>([
    ["a schema that defines such names", { tools: [{ type: "function", name: "f", parameters: schema }, { name: "ReportError", description: "Tells us about it", input_schema: schema }] }],
    ["a call of a tool named like an error", { name: "LogError", args: { text: "all good" } }],
    ["names that only look like it", { tokens: 3, max_tokens: 9, token_count: 1, key: "k", token: "hello", secret: "a surprise party", auth: "oauth2", credential: "a passport", credentials: "include", bearer: "Ann", secret_santa: "Ann", passwordless: "yes", cookies_accepted: "all of them" }],
    ["a cause of something else", { weather: { cause: "heavy rain today" }, storm: { cause: { kind: "wind", note: "from the west" } } }],
    ["no value", { password: null, authorization: false, cookie: true, error: null }],
    ["words beside a status that is fine", { status: "completed", details: WHY, message: WHY }],
    ["a signed link", { url: "https://h.example/x?X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE&X-Amz-Security-Token=a1b2&X-Amz-Signature=ab12&sig=a%2Bb", other: "https://h.example/x?pageToken=p1&next_page_token=2&tokens=3&key=reports/a.pdf", policy: "https://h.example/x?Policy=eyJhIjoxfQ&Signature=a~b&Key-Pair-Id=K1" }],
    ["bytes with a type", { a: "data:application/pdf;base64,JVBERi0xLjQK", b: "data:text/plain;base64,c2stcHJvai1hYmM=", c: "data:image/png;base64,iVBO-Rw0_KGgo", d: "data:text/plain,hello%20there", e: "data:," }],
    ["the names of a schema in short", { parameters: { password: "string", api_key: "text", error: "string", errorMessage: "string" }, properties: { error: { type: "object", properties: { message: { type: "string", description: "What went wrong" } } } } }],
    ["data of a drawing", { image: "data:image/svg+xml,%3Csvg%20a='b'%3E", font: "data:;base64,AAAA" }],
    ["data of a picture", { image: `data:image/png;base64,${"iVBORw0KGgo/token+Bearer".repeat(40)}` }],
    ["a signature and sealed text", { thoughtSignature: "AIza/sk-ant-api03-abcdefghijklmnopqrstu+AKIAFAKEFAKEFAKEFAKE=", part: { thought_signature: "eyJhbGciOiJ/sk-abcdefghijklmnopqrstuvwxyz0123", signature: "a+sk-abcdefghijklmnopqrstuvwxyz0123", encrypted_content: "gAAA/sk-abcdefghijklmnopqrstuvwxyz0123" } }],
    ["a member that a provider sealed under a name of its own", { encrypted_stdout: "gAAA/sk-abcdefghijklmnopqrstuvwxyz0123", part: { encrypted_index: "Zz/sk-abcdefghijklmnopqrstuvwxyz0123", encryptedIndex: "a+sk-abcdefghijklmnopqrstuvwxyz0123"}, parameters: { encryptedStderr: "gAAA/sk-abcdefghijklmnopqrstuvwxyz0123" } }],
    ["a signature that begins or ends like a key", { signature: `sk-${"aB3-_".repeat(80)}`, part: { thoughtSignature: "AIzaSyD0abcdefghijklmnopqrstuvwxyz01+/Zz==", thought_signature: "Zz/sk-abcdefghijklmnopqrstuvwxyz0123" } }],
    ["the bytes of a file", { inlineData: { mimeType: "image/png", data: `${"iVBORw0KGgo".repeat(8)}/AKIAFAKEFAKEFAKEFAKE/${"A".repeat(20)}` } }],
    ["a plain list", { names: ["password", "api_key", "token", "oauth"], pairs: [["a", "b"], ["c", "d"]] }],
    ["values of every kind", { a: [1, null, true, "", {}, []], b: { c: 0.5 } }],
  ])("%s", (_, native) => {
    expect(closed(native)).toEqual(native);
    expect(open(native)).toEqual(native);
  });
});

describe("publicNative: whatever comes in", () => {
  it("never throws, changes nothing of the host's, and gives the same again", () => {
    const loop: Record<string, unknown> = { error: failure() };
    loop["self"] = loop;
    let deep: unknown = { error: WHY };
    for (let i = 0; i < 20_000; i++) deep = [deep];
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const native of [undefined, null, 0, "x", Symbol("s"), () => 1, loop, deep, revoked.proxy, { get error() { throw new Error(WHY); } }, new Map([["a", 1]])]) {
      expect(JSON.stringify(closed(native))).not.toContain(WHY);
      expect(closed(closed(native))).toEqual(closed(native));
    }
    const mine = { error: failure(), password: KEY };
    const before = structuredClone(mine);
    closed(mine);
    expect(mine).toEqual(before);
  });
  it("a __proto__ member is left out", () => {
    expect(closed(JSON.parse('{"a":1,"__proto__":{"b":2},"error":{"message":"m m","__proto__":{"c":3}}}'))).toEqual({ a: 1, error: { message: REQUEST_FAILED } });
  });
});

describe("an address that holds another one, escaped", () => {
  const made = "q8ZkT4vLw2Nx9RbYc7Md5Hs3";
  const once = encodeURIComponent;
  const read = (x: string) => (publicNative({ x }, { carryErrorText: false } as never) as { x: string }).x;
  it.each<[string, (inner: string) => string]>([
    ["in a parameter", (inner) => `https://p.test/?url=${once(inner)}&page=2`],
    ["in the path", (inner) => `https://p.test/${once(inner)}/end`],
    ["after the #", (inner) => `https://p.test/#${once(inner)}`],
    ["escaped twice", (inner) => `https://p.test/?url=${once(once(inner))}`],
  ])("%s", (_, address) => {
    for (const inner of [`https://g.test/?access_token=${made}&a=b`, `{"password":"${made}"}`, `https://g.test/?key=AIza${"Sy1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU1vW"}`]) {
      const out = read(address(inner));
      expect(out).toContain("[removed]");
      expect(out).toBe(address(inner.replace(/q8Zk\w+|AIza\w+/, "REMOVED")).replace("REMOVED", "[removed]"));
    }
  });
  it("with the sign after the name as it is", () => {
    const start = once("https://g.test/v1?");
    for (const [text, clean] of [[`access_token=${made}`, "access_token=[removed]"], [`a=b&access_token=${made}&n=1`, "a=b&access_token=[removed]&n=1"], [`password=hunter2%26n%3D1`, "password=[removed]%26n%3D1"], [`x%26api_key=${made}`, "x%26api_key=[removed]"]]) {
      for (const before of ["https://p.test/?url=", "https://p.test/get/"]) expect(read(before + start + text)).toBe(before + start + clean);
    }
    for (const stays of [`page_token=${made}`, `X-Amz-Security-Token=${made}`, "token=word", "max_tokens=8192"]) expect(read(`https://p.test/get/${start}${stays}`)).toBe(`https://p.test/get/${start}${stays}`);
  });
  it("a signed link and the mark of a page stay", () => {
    for (const inner of [`https://s3.test/f?X-Amz-Security-Token=${made}&X-Amz-Signature=${made}`, `https://g.test/list?page_token=${made}&next=1`]) expect(read(`https://p.test/?url=${once(inner)}`)).toBe(`https://p.test/?url=${once(inner)}`);
  });
});

describe("publicNative: a text in an address, and more names for a token", () => {
  const KEY = `sk-proj-${"a1B2".repeat(12)}`;
  const JWT = `eyJ${"a1B2".repeat(6)}.eyJ${"c3D4".repeat(6)}.${"e5F6".repeat(6)}`;
  const u = (v: string) => (closed({ u: v }) as { u: string }).u;
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  it.each(["key " + KEY, KEY, "password=hunter2hunter2", `{"api_key":"abcdef123456"}`, `Authorization: Bearer ${JWT}`, "grüße ü password=hunter2hunter2"])("the text in a data address is read plain: %s", (t) => {
    for (const form of [`data:text/plain,${encodeURIComponent(t)}`, `data:,${encodeURIComponent(t)}`, `data:text/plain;charset=utf-8,${t.replaceAll(" ", "%20")}`, `data:text/html;base64,${b64(t)}`, `data:application/json;base64,${b64(t)}`, `data:application/vnd.x+json;base64,${encodeURIComponent(b64(t))}`]) {
      const out = u(form);
      const body = out.slice(out.indexOf(",") + 1);
      const plain = form.includes("base64") ? Buffer.from(decodeURIComponent(body), "base64").toString("utf8") : decodeURIComponent(body);
      expect(plain, form).toContain("[removed]");
      for (const secret of [KEY, "hunter2", "abcdef123456", JWT.slice(0, 20)]) expect(plain, form).not.toContain(secret);
      expect(out.slice(0, out.indexOf(","))).toBe(form.slice(0, form.indexOf(",")));
    }
  });
  it("whatever the encoding of the text, and without a type; every other byte comes back", () => {
    const latin = (t: string): string => Buffer.from(t, "latin1").toString("base64");
    const text = `gr\u00fc\u00dfe \u00e9 key ${KEY} caf\u00e9`;
    for (const type of ["text/plain", "", ";charset=iso-8859-1", "application/octet-stream"]) {
      expect(u(`data:${type};base64,${latin(text)}`)).toBe(`data:${type};base64,${latin(text.replace(KEY, "[removed]"))}`);
    }
    expect(u(`data:;base64,${b64(`{"api_key":"abcdef123456"}`)}`)).toBe(`data:;base64,${b64(`{"api_key":"[removed]"}`)}`);
    const file = `data:application/octet-stream;base64,${Buffer.from(`\0\x01${KEY}\0`, "latin1").toString("base64")}`;
    expect(u(file)).toBe(file);
  });
  it("a form, a space before the address, and a coloured log", () => {
    expect(u(`data:application/x-www-form-urlencoded;base64,${b64("user=ann&password=hunter2hunter2")}`)).toBe(`data:application/x-www-form-urlencoded;base64,${b64("user=ann&password=[removed]")}`);
    expect(u(` \ndata:text/plain;base64,${b64(KEY)}`)).toBe(` \ndata:text/plain;base64,${b64("[removed]")}`);
    expect(u(`data:application/octet-stream;base64,${b64(`\x1b[31mkey ${KEY}\x1b[0m`)}`)).toBe(`data:application/octet-stream;base64,${b64("key [removed]")}`);
  });
  describe("a long one", () => {
    const long = (n: number, first = KEY): string => `data:text/csv;base64,${b64(`${first} ${"a,".repeat(n)}`)}`;
    it("is read as well, and above a million characters a text is left out", () => {
      expect(u(long(300_000))).toBe(long(300_000, "[removed]"));
      expect(u(long(400_000))).toBe("[removed]");
      expect(u(`data:text/plain,${"a%20".repeat(260_000)}`)).toBe("[removed]");
    });
    it("bytes stay, however many", () => {
      const bytes = `data:application/octet-stream;base64,${Buffer.alloc(1_000_000, 7).toString("base64")}`;
      const picture = `data:image/png;base64,${"iVBORw0KGgo".repeat(100_000)}`;
      expect([u(bytes), u(picture)]).toEqual([bytes, picture]);
    });
    it("also for escaped ones", () => {
      const ten = Array.from({ length: 10 }, () => `data:text/csv,key%20${KEY}%20${"a%2C".repeat(210_000)}`);
      expect((closed({ ten }) as { ten: string[] }).ten.map((v) => (v === "[removed]" ? v : v.slice(0, 32)))).toEqual(["data:text/csv,key%20[removed]%20", ...Array.from({ length: 9 }, () => "[removed]")]);
    });
    it("reads every format that is a text, and leaves every file that is none", () => {
      const text = btoa(`<a>sk-proj-${KEY}abcdefghijklmnop</a>`);
      const isRead = (type: string): boolean => JSON.stringify(publicNative({ u: `data:${type};base64,${text}` }, { carryErrorText: false })) !== JSON.stringify({ u: `data:${type};base64,${text}` });
      const texts = ["text/plain", "text/html", "text/csv", "message/rfc822", "image/svg+xml", "APPLICATION/XML", "application/xhtml+xml", "application/ld+json", "application/geo+json", "application/json-seq", "application/x-ndjson", "application/yaml", "application/x-yaml", "application/toml", "application/sql", "application/x-sql", "application/javascript", "application/x-sh", "application/x-pem-file", "application/x-shellscript", "application/jsonc", "application/json-lines", "application/x-json-stream", "application/x-mysql", "application/xmlrpc", "application/x-yaml-config", "application/vnd.acme.newjsonthing", "application/vnd.recordare.musicxml+xml", "application/x-www-form-urlencoded", "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"];
      expect(texts.filter((type) => !isRead(type))).toEqual([]);
      const files = ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/vnd.sun.xml.writer", "application/vnd.sqlite3", "application/x-sqlite3", "application/geopackage+sqlite3", "application/vnd.recordare.musicxml", "application/vnd.wap.wbxml", "application/x-shockwave-flash", "application/ubjson", "application/x-mssql-backup", "application/vnd.oasis.opendocument.text", "application/msword", "application/x-tar", "model/step-xml+zip", "application/pdf", "application/zip", "application/epub+zip", "image/png", "audio/mpeg", "video/mp4", "font/woff2"];
      expect(files.filter(isRead)).toEqual([]);
    });
    it("the pieces of one event share a limit if the package gives them one", () => {
      const pieces = Array.from({ length: 4 }, () => long(330_000));
      const limit = readLimit();
      const by = (more: object): JsonValue[] => pieces.map((piece) => publicNative(piece, { carryErrorText: false, ...more }));
      expect(by({ limit })).toEqual([long(330_000, "[removed]"), "[removed]", "[removed]", "[removed]"]);
      expect(by({})).toEqual(pieces.map(() => long(330_000, "[removed]")));
    });
    it("the million counts for all of a native together, and anew for the next", () => {
      const ten = Array.from({ length: 10 }, () => long(330_000));
      expect(ten[0]!.length).toBeGreaterThan(850_000);
      const read = [long(330_000, "[removed]"), ...Array.from({ length: 9 }, () => "[removed]")];
      expect(closed({ ten })).toEqual({ ten: read });
      expect(closed({ ten })).toEqual({ ten: read });
      expect(closed({ ten: ten.slice(0, 1), short: `data:,${encodeURIComponent(`key ${KEY}`)}` })).toEqual({ ten: read.slice(0, 1), short: "data:,key%20[removed]" });
    });
  });
  it("a data address without a key, a picture, and one that is broken stay as they are", () => {
    for (const v of ["data:text/plain,a%20word%2C%20and%20100%25", `data:text/plain;base64,${b64("Grüße, 100 %")}`, `data:image/png;base64,${"iVBORw0KGgo".repeat(20)}`, "data:text/plain,100%", "data:text/plain;base64,***", "data:,"]) expect(u(v)).toBe(v);
  });
  it("a member with such a name goes as a link's parameter does, and one that only ends in the word stays", () => {
    for (const name of ["csrf_token", "csrfToken", "X-CSRF-Token", "xsrf-token", "invite_token", "password_reset_token"]) expect(closed({ [name]: "abc", kept: 1 })).toEqual({ kept: 1 });
    for (const [name, value] of [["page_token", "abc"], ["nextPageToken", "abc"], ["max_tokens", 9], ["stop_token", "abc"], ["csrf_tokens_issued", 2]] as const) expect(closed({ [name]: value })).toEqual({ [name]: value });
  });
  it("an escaped text in a link's parameter is read plain, and a longer name for a token counts too", () => {
    expect(u(`https://h.example/?q=${encodeURIComponent("password=hunter2hunter2")}&n=1`)).toBe("https://h.example/?q=password%3D[removed]&n=1");
    expect(u(`https://h.example/?next=${encodeURIComponent(`https://i.example/?api_key=abcdef123456&b=2`)}`)).not.toContain("abcdef123456");
    for (const name of ["csrf_token", "csrfToken", "xsrf-token", "invite_token", "token"]) expect(u(`https://h.example/?${name}=abc&b=2`)).toBe(`https://h.example/?${name}=[removed]&b=2`);
    for (const name of ["fb_page_token", "login_next_token", "user.page.token"]) expect(u(`https://h.example/?${name}=abc`)).toBe(`https://h.example/?${name}=[removed]`);
    for (const name of ["page_token", "nextPageToken", "NextToken", "prev_page_token", "continuation-token", "$skiptoken", "%24deltatoken", "pagination_token", "paginationToken", "start_token", "resumeToken", "scroll_token", "syncToken", "tokens"]) expect(u(`https://h.example/?${name}=abc`)).toBe(`https://h.example/?${name}=abc`);
    expect(u("https://h.example/?q=a%20b&x=100%")).toBe("https://h.example/?q=a%20b&x=100%");
  });
});

describe("isSealed", () => {
  const LOOKS = "gAAA/sk-abcdefghijklmnopqrstuvwxyz0123==";
  it("goes by the name and by the look of the value", () => {
    for (const name of ["signature", "thoughtSignature", "thought_signature", "textSignature", "thinkingSignature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex", "redactedThinking", "redacted_content"]) {
      expect(isSealed(name, LOOKS), name).toBe(true);
      expect(isSealed(name, `sk-${"aB3-_".repeat(80)}`), name).toBe(true);
      for (const value of ["password=hunter2pass", "token=abc", "a=b=", "abc===", `sk-proj-${KEY}abcdefghijklmnop`, `sk-proj-${KEY}abcdefghijklmnop==`, "a text with words", "", 1, null, [LOOKS]]) expect(isSealed(name, value), `${name} ${String(value)}`).toBe(false);
    }
    for (const name of ["encrypted", "encryptedly", "my_encrypted_content", "signatures", "data", "encrypted_password", "encryptedApiKey", "encrypted_token", "encryptedToken", "encrypted_secret", "encryptedCredentials", "encrypted_tokens", "encryptedApiKeys", "encrypted_cookies", "encrypted_key", "encryptedKeys", "__proto__", ""]) expect(isSealed(name, LOOKS), name).toBe(false);
  });
});

it("`pwd` stays only if it begins like a full path", () => {
  for (const pwd of ["/home/me", "C:\\Users\\me", "c:/work", "~", "~/work", "\\\\server\\share", true, null]) expect(publicNative({ a: { pwd } }, { carryErrorText: true })).toEqual({ a: { pwd } });
  for (const pwd of ["hunter2", "Ab9/xK2", "a\\b", "", 1234, ["x"]]) for (const name of ["pwd", "PWD", "Pwd"]) expect(publicNative({ a: { [name]: pwd, b: 1 } }, { carryErrorText: true })).toEqual({ a: { b: 1 } });
});

describe("a large file", () => {
  it("stays whole, and what stands beside it goes out", () => {
    for (const file of ["A".repeat(9_000_000), `data:image/png;base64,${"A".repeat(9_000_000)}`]) for (const name of ["data", "note"]) expect(JSON.stringify(publicNative({ id: "a", [name]: file }, { carryErrorText: true })) === JSON.stringify({ id: "a", [name]: file })).toBe(true);
  });
  it("is told from a text by what can stand in base64", () => {
    const line = "Ab9+".repeat(19);
    const file = Array.from({ length: 6 }, () => line).join("\n");
    expect([publicFile(file), publicFile("Ab9+".repeat(20), true), publicFile(`${file.slice(0, -2)}==`)]).toEqual([file, "Ab9+".repeat(20), `${file.slice(0, -2)}==`]);
    expect([publicFile("Ab9+".repeat(20)), publicFile(`${file} a text`), publicFile(`NAME=${file}`)]).toEqual([undefined, undefined, undefined]);
  });
});

it("a data address and a text with such a word at its beginning stay as they are", () => {
  const read = (text: string): unknown => publicNative({ text }, { carryErrorText: true });
  for (const text of ["data: 12 rows, 3 columns", "data:text/plain,a%20word", "data:image/png;name=token;base64,iVBORw0KGgo=", "data:;auth=x1;base64,iVBORw0KGgo=", "data:text/plain;charset=utf-8,Hi, all", "data:image/svg+xml;key=logo;base64,PHN2Zz4=", "data:text/csv;code=20270102,id name", "data:text/plain; charset=utf-8;key=abc,hello%20world", "data:text/csv ;code=20270102,id,name\nann,12"]) expect(read(text)).toEqual({ text });
});

it("the names of members stay, also those that are an address", () => {
  const members = { id: 1, "x-request-id": 2, "https://a.example/x?b=1": 3, "Content-Type": 4, "password:min_length": 5, "12:30": 6, "a b": 7, "npm:react@18.2.0": 8, "12:30@hall": 9, "user:ann@a.example": 10, "image:tag@sha256:0a1b": 11 };
  expect(publicNative(members, { carryErrorText: true })).toEqual(members);
  for (const failure of [true, false]) expect(Object.keys(members).map(publicNames(members, { failure }))).toEqual(Object.keys(members));
});

it("a name that can't go out has one number, whoever asks for it and in whichever order", () => {
  const long = ["a", "b", "c"].map((letter) => letter.repeat(10_001));
  const members = Object.fromEntries([...long, "id"].map((name) => [name, name.slice(0, 2)]));
  const numbered = ["[removed]", "[removed] 2", "[removed] 3"];
  const nameOf = publicNames(members);
  expect([nameOf(long[2]!), nameOf(long[0]!), nameOf(long[1]!), nameOf(long[2]!), nameOf("id")]).toEqual([numbered[2], numbered[0], numbered[1], numbered[2], "id"]);
  expect(publicNative(members, { carryErrorText: true })).toEqual({ [numbered[0]!]: "aa", [numbered[1]!]: "bb", [numbered[2]!]: "cc", id: "id" });
});

it("`publicValues` takes what a name calls a secret, and no count, no switch and no other value", () => {
  const read = (members: { [k: string]: JsonValue }): unknown => Object.fromEntries(Object.entries(members).map(([name, value]) => [name, publicValues(members)(name, value)]));
  expect(read({ password: "x", api_key: "a", DB_PASSWORD: "b", token: "abc", secret: ["a", "b"], pin: "1", passwd: 1234 })).toEqual({ password: "[removed]", api_key: "[removed]", DB_PASSWORD: "[removed]", token: "[removed]", secret: ["[removed]", "[removed]"], pin: "1", passwd: "[removed]" });
  const stays = { note: "x", password: 0, db_password: 1, password_attempts: 3, max_tokens: 9, tokens: 5, token: 512, passphrase: null, pwd: "/home/ann/project", secret: { a: "x" }, api_key: "", author: "Ann", keyboard: "us" };
  expect(read(stays)).toEqual(stays);
  const list = ["id", "name", "password", "created_at"];
  expect(list.map((value, i) => publicValues(list)(i, value))).toEqual(list);
});

it("the way of the README through the data of a failed tool keeps what is no secret", () => {
  function byName(value: JsonValue, depth = 0): JsonValue {
    if (typeof value === "string") return /^\s*data:/i.test(value) ? publicData(value) : value;
    if (typeof value !== "object" || value === null) return value;
    if (depth === 500) return "[removed]";
    if (Array.isArray(value)) return value.map((one) => byName(one, depth + 1));
    const valueOf = publicValues(value);
    return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, byName(valueOf(name, one), depth + 1)]));
  }
  const failed: JsonValue = { ok: false, tries: 3, token: "x", list: [{ secret: "y", note: "kept" }, ["id", "password", "name"]], usage: { total_tokens: 12 }, picture: `data:image/png;base64,${"Ab9+".repeat(40)}` };
  const shown = publicNative(byName(failed), { carryErrorText: true });
  expect(shown).toEqual({ ok: false, tries: 3, token: "[removed]", list: [{ secret: "[removed]", note: "kept" }, ["id", "password", "name"]], usage: { total_tokens: 12 }, picture: `data:image/png;base64,${"Ab9+".repeat(40)}` });
  let deep: JsonValue = "x";
  for (let i = 0; i < 100_000; i++) deep = i % 2 === 0 ? [deep] : { deep };
  expect(JSON.stringify(byName(deep))).toContain("[removed]");
});

it("a file in either kind of base64 is a file, and a short name or a list of settings is none", () => {
  for (const file of ["Ab9-_".repeat(100), Array(9).fill("Ab9+/".repeat(15)).join("\r\n")]) expect(publicFile(file)).toBe(file);
  for (const text of [Array(30).fill("a-name_of-20-letters").join("\n"), "Ab9-_+/c".repeat(60), "my-name_of-a_thing", "Ab9-_".repeat(20), Array(30).fill("NAME_OF=a_value-of").join("\n")]) expect([publicFile(text), publicFile(text, true)]).toEqual([undefined, undefined]);
});

it("a file and a text in an address stay in what failed, in the letters of both kinds of base64", () => {
  const line = "Ab9-_".repeat(15);
  for (const address of [`data:image/png;base64,${"Ab9+".repeat(40)}`, `data:application/pdf;name=a.pdf;base64,${line.repeat(8)}`, `data:text/plain;base64,${btoa("a word")}`, "data:text/plain,a%20word", "data:,", "data:image/svg+xml,%3Csvg%2F%3E", "a word"]) expect(publicData(address)).toBe(address);
});
