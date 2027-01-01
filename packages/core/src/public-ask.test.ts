import { describe, expect, it } from "vitest";
import { AgPausedAsk, type JsonValue } from "./agjson.js";
import { HOST_ASK, readHostReport } from "./host-report.js";
import { addressWithoutLogin, withoutLogins } from "./address-login.js";
import { publicAsk } from "./public-ask.js";

const ask = (url: string, more: Partial<AgPausedAsk> = {}): AgPausedAsk => ({ askId: "q", kind: "url", url, ...more });

describe("the address of a question", () => {
  it.each(["https://a.example/sign?x=1#y", "http://localhost:3000/", "HTTPS://A.example", "https://a.example/@me", "https://a.example/?mail=me@b.example"])("%s goes out, and nothing else changes", (url) => {
    const one = ask(url, { message: `Open ${url}`, metadata: { at: url } });
    expect(JSON.stringify(publicAsk(one))).toBe(JSON.stringify(one));
  });
  it.each(["?next=https://me:secret@b.example/", "?a=1&next=https%3A%2F%2Fme%3Asecret%40b.example%2F", "go/https://secret@b.example/x", "#https:%2F%2Fme:secret@b.example", "?next=https:%5C%5Cme:secret%40b.example", "?x=%zz&next=https://me:secret@b.example", "?next=https://me:se/secret@b.example", "?next=https%3A%2F%2Fme%3Ase%23secret%40b.example", `?next=${encodeURIComponent(encodeURIComponent("https://me:secret@b.example/"))}`, `?a=${[1, 2, 3, 4, 5, 6, 7].reduce((v) => encodeURIComponent(v), "https://me:secret@b.example/")}`])("an address in which another one has a login doesn't go out: %s", (rest) => {
    const url = `https://a.example/${rest}`;
    expect(publicAsk(ask(url, { message: `Open ${url}`, reason: url }))).toEqual({ askId: "q", kind: "url", message: "Open [removed]", reason: "[removed]" });
  });
  it.each(["https://login.example/a?redirect_uri=http://localhost:8080&login_hint=me@mail.example", "https://[::1]:8080/x?u=me@b.example", "https://a.example/auth?redirect_uri=myapp://callback&login_hint=me@b.example", "https://a.example/auth?state=https%3A%2F%2Fb.example%7Cme%40c.example",
    `https://a.example/auth?claims=${encodeURIComponent('{"email":"me@b.example","iss":"https://c.example"}')}`, "https://a.example/@me/https://b.example", "http://10.0.0.1:80/?x=[a@b]", "https://login.example/a?redirect_uri=http%3A%2F%2Flocalhost%3A8080%3Fuser%3Dme%40mail.example&login_hint=me%40mail.example", "https://a.example/x?q=100%&mail=me@b.example", "https://a.example/?to=mailto:me@b.example",
    "https://login.example/a?redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcb&login_hint=me%40mail.example", "https://login.example/a?scope=openid%20a%40b.example%20c%40d.example", "https://login.example/a?state=x%40y%26z&nonce=a:b&redirect_uri=http://localhost&s=a%26b@c", "https://login.example/a?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A8080%2F&login_hint=me%40mail.example",
    "https://login.example/a?redirect_uri=https%3A%2F%2Fapp.example%2Fcb%3Fuser%3Dme%40mail.example", "https://login.example/a?redirect_uri=https%3A%2F%2Fapp.example%3Fu%3Dme%2540mail.example"])("a mail address in one is no login: %s", (url) => {
    const one = { ...ask(url), reason: url, message: `Open ${url} now`, metadata: { a: url }, authConfig: { scheme: "oauth2", authorizationUrl: url } };
    expect(publicAsk(one)).toEqual(one);
  });
  it("an empty login in one is none", () => expect(publicAsk(ask("https://a.example/?next=https://:@b.example/")).url).toBeDefined());
  it("a login that is escaped, once or many times, goes from every member", () => {
    for (let n = 1, inner = "https://me:secret@b.example/"; n < 9; n++) {
      inner = encodeURIComponent(inner);
      const at = `https://a.example/?next=${inner}&x=1`;
      const out = publicAsk({ askId: "q", kind: "auth", message: `Open ${at} now`, metadata: { at }, authConfig: { scheme: "x", authorizationUrl: at } });
      expect(JSON.stringify(out)).not.toContain("secret");
      expect(out.message).toMatch(/^Open \S+ now$/);
    }
  });
  it("a question without one stays as it is", () => {
    const one: AgPausedAsk = { askId: "q", kind: "approval", message: "javascript:alert(1)" };
    expect(publicAsk(one)).toEqual(one);
  });
  const REFUSED = ["javascript:alert(1)", "JavaScript:alert(1)", "java\nscript:alert(1)", " javascript:alert(1) ", "data:text/html,<b>x</b>", "file:///etc/x", "app://open/me", "blob:https://a.example/1", "https://me:secret@a.example/", "https://me@a.example", "https:/\\me:secret@a.example/", "HTTPS://me:secret@A.example:443/x/"];
  it.each(REFUSED)("%s stands nowhere in the question", (url) => {
    const { href } = new URL(url);
    const more = {
      message: `Open ${url} now, or ${href}.`,
      reason: url,
      schema: { default: url, properties: { [url]: { enum: [url, "b"] } } },
      metadata: { at: href, list: [{ [`see ${url}`]: `<${url}>` }] },
      authConfig: { scheme: "oauth2", clientId: url },
      choices: [{ id: "a", label: `Go to ${url}`, value: { at: url } }],
      grantModes: [{ id: "once", label: url, description: href }],
    };
    const out = publicAsk(ask(url, more));
    const said = JSON.stringify(out);
    for (const form of [url, href, url.trim()]) expect(said).not.toContain(JSON.stringify(form).slice(1, -1));
    expect(said).not.toContain("secret");
    expect(out).not.toHaveProperty("url");
    expect(out).toMatchObject({ askId: "q", kind: "url", message: "Open [removed] now, or [removed].", reason: "[removed]", authConfig: { scheme: "oauth2", clientId: "[removed]" }, choices: [{ id: "a", label: "Go to [removed]", value: { at: "[removed]" } }], grantModes: [{ id: "once", label: "[removed]", description: "[removed]" }] });
    expect(AgPausedAsk.safeParse(out).success).toBe(true);
    expect(publicAsk(out)).toEqual(out);
  });
  it.each(["/relative", "a.example/x", "https://", "/", "//"])("%s is no address: it goes, only a text that is the same goes with it, and no name", (url) => {
    expect(publicAsk(ask(url, { message: `Open ${url} now`, reason: url, metadata: { [url]: "x", other: `${url}!` } }))).toEqual({ askId: "q", kind: "url", message: `Open ${url} now`, reason: "[removed]", metadata: { [url]: "x", other: `${url}!` } });
  });
  it("one that is no text goes", () => {
    for (const url of [["javascript:x"], { toString: "javascript:x" }, 1, null, true]) expect(publicAsk({ askId: "q", kind: "url", url, message: "m" })).toEqual({ askId: "q", kind: "url", message: "m" });
  });
  it("a login in one that only lacks its scheme goes from every text", () => {
    const metadata = { a: "go to //me:secret@a.example now", b: "//me:secret@a.example", c: '{"at":"//me:secret@a.example/x"}' };
    expect(publicAsk({ askId: "q", kind: "form", metadata }).metadata).toEqual({ a: "go to [removed] now", b: "[removed]", c: '{"at":"[removed]"}' });
    const code = { a: "x = 1; //todo me@a.example", b: "// note: ask me@a.example", c: "https://a.example//b:c" };
    expect(publicAsk({ askId: "q", kind: "form", metadata: code }).metadata).toEqual(code);
  });
  it("one that only lacks its scheme stands nowhere in the question", () => {
    const url = "//me:secret@a.example/x";
    expect(publicAsk(ask(url, { message: `Open ${url} now`, metadata: { [url]: [`<${url}>`] } }))).toEqual({ askId: "q", kind: "url", message: "Open [removed] now", metadata: { "[removed]": ["<[removed]>"] } });
  });
  it("an empty one is none", () => {
    expect(publicAsk(ask("", { message: "", metadata: { "": "" } }))).toEqual({ askId: "q", kind: "url", message: "", metadata: { "": "" } });
  });
  it("what an answer brings back stays, also where it holds the address", () => {
    const url = "app://open/me";
    const back = { askId: url, toolCallId: `c ${url}`, requestState: `{"at":"${url}"}`, inputKey: url, token: `t.${url}`, expiresAt: "2027-01-01T00:00:00Z", choices: [{ id: url, label: "Go" }], grantModes: [{ id: url, label: "Once" }] };
    expect(publicAsk(ask(url, { ...back, message: url }))).toEqual({ kind: "url", ...back, message: "[removed]" });
  });
  it("other addresses stay", () => {
    const authConfig = { scheme: "oauth2", authorizationUrl: "https://login.example/a?x=me@b.example", tokenUrl: "app://token/t" };
    expect(publicAsk(ask("https://me:secret@a.example/", { authConfig, message: "Or https://b.example" }))).toEqual({ askId: "q", kind: "url", authConfig, message: "Or https://b.example" });
  });
  it.each(["https://me:secret@a.example/t", "https://me@a.example/t", "https://:secret@a.example/t", "ftp://me:secret@a.example/t", "HTTPS://ME:secret@A.example:443/t"])("%s goes out in no member, whatever the url is", (login) => {
    for (const url of ["https://b.example/", undefined, "app://x"]) {
      const out = publicAsk({ askId: login, kind: "auth", ...(url !== undefined ? { url } : {}), token: login, requestState: login, message: `Use ${login} now`, metadata: { [login]: 1, deep: [{ at: login }] }, authConfig: { scheme: "oauth2", authorizationUrl: login, tokenUrl: ` ${login}`, clientId: "c" } });
      expect(out).toEqual({ askId: login, kind: "auth", ...(url === "https://b.example/" ? { url } : {}), token: login, requestState: login, message: "Use [removed] now", metadata: { "[removed]": 1, deep: [{ at: "[removed]" }] }, authConfig: { scheme: "oauth2", authorizationUrl: "[removed]", tokenUrl: "[removed]", clientId: "c" } });
    }
  });
  it.each(["the", "oauth2", " ", "form"])("a plain word, %j, goes as an address and stays wherever else it stands", (url) => {
    const more = { message: url, schema: { type: url, [url]: url }, authConfig: { scheme: url } };
    expect(publicAsk(ask(url, more))).toEqual({ askId: "q", kind: "url", ...more });
  });
  it("a login that stands in the query of another address, or has a tab in it, goes", () => {
    const out = publicAsk({ askId: "q", kind: "form", metadata: { a: "https://a.example/go?next=https://me:secret@b.example/", b: "https://a.example/#https://me:secret@b.example", c: "https://m\te:secret@a.example/a", d: "ht\ntps://me:secret@a.example/a", e: "Hello\nhttps://me:secret@a.example/a" } });
    expect(JSON.stringify(out)).not.toContain("secret");
    expect(out.metadata).toMatchObject({ a: "[removed]", b: "[removed]", c: "[removed]", e: "Hello\n[removed]" });
  });
  it("a login goes however deep its address stands in others, and in a list whose signs its password has", () => {
    const nest = (inner: string, n: number, escape: boolean): string => Array.from({ length: n }).reduce<string>((v) => `https://a.example/?r=${escape ? encodeURIComponent(v) : v}`, inner);
    for (const n of [1, 5, 6, 7, 20]) for (const escape of [true, false]) {
      const out = publicAsk({ askId: "q", kind: "url", url: nest("https://me:secret@b.example/", n, escape), metadata: { at: nest("https://me:secret@b.example/", n, escape) } });
      expect(JSON.stringify(out), `${n} ${escape}`).not.toContain("secret");
      const clean = nest("https://b.example/x?a=1", n, escape);
      expect(publicAsk({ askId: "q", kind: "url", url: clean })).toHaveProperty("url", clean);
    }
    for (const sign of [";", ",", "|"]) expect(JSON.stringify(publicAsk({ askId: "q", kind: "form", metadata: { at: `https://a.example/?q=see+https://me:secret${sign}x@b.example` } }))).not.toContain("secret");
    for (const clean of ["https://a.example/?q=see+https://b.example,me@c.example", "https://a.example/?q=https://b.example|me@c.example", "/a@b /c@d ?x=@me"]) expect(publicAsk({ askId: "q", kind: "form", metadata: { at: clean } }).metadata).toEqual({ at: clean });
  });
  it("a blank or a line break in a login doesn't hide it, and one after an address begins a text", () => {
    // Not as the `url` too: then the address goes from everywhere, and this would prove nothing.
    for (const at of ["https://me:sec\nret@b.example/cb", "https://me:secret\r\n@b.example", "https://me:secret x@b.example/", "https://m e:secret@b.example/", "\n https://me:sec ret@b.example/cb \n"]) {
      const out = publicAsk({ askId: "q", kind: "auth", metadata: { at }, authConfig: { scheme: "x", authorizationUrl: at } });
      expect(out, JSON.stringify(at)).toEqual({ askId: "q", kind: "auth", metadata: { at: "[removed]" }, authConfig: { scheme: "x", authorizationUrl: "[removed]" } });
    }
    for (const at of ["https://a.example ask me@b.example", "https://a.example\nMail me@b.example", "https://a.example\nMail: me@b.example", "http://localhost:8080 mailto:me@b.example", "https://a.example mail:me@b.example", "http://a.example see @me", "https://a.example @me", "http://localhost:8080 @me", "http://localhost:8080 me@b.example", "https://{host}:{port} or not", "https://a.example: me@b.example", "https://a.example : me@b.example", "https://a.example,https://b.example me@c.example", "https:/ /a.example"]) {
      for (const text of [at, `See ${at}, please`]) expect(publicAsk({ askId: "q", kind: "form", metadata: { text } }).metadata).toEqual({ text });
    }
    // The same in the middle of a text: only the address goes.
    for (const at of ["https://me:sec\nret@b.example/cb", "https://me:secret\r\n@b.example", "https://me:secret x y@b.example/", "https://m e:secret@b.example/", "https://m\te:secret@b.example/", "https://me:1234 @b.example", "https://me:sec\tret@b.example", "https://me\n:secret@b.example", "https://me: secret@b.example", "https://me:\tsecret@b.example/cb"]) {
      expect(publicAsk({ askId: "q", kind: "form", message: `Open (${at} now, or https://c.example` }).message, JSON.stringify(at)).toBe("Open ([removed] now, or https://c.example");
    }
  });
  it("a login in an address inside of another one goes, whatever blank stands in it", () => {
    const logins = ["https://me:secret@b.example/cb", "https://m\ne:secret@b.example", "https://me.you: secret@b.example", "https://me:1234 secret@b.example", "https:me:secret@b.example"];
    const around = [(u: string) => `https://a.example/auth?a b=1&r=${encodeURIComponent(u)}&s=https://c.example`, (u: string) => `https://a.example/a b/${encodeURIComponent(u)}/x`, (u: string) => `https://a.example/x#r=${encodeURIComponent(encodeURIComponent(u))}`, (u: string) => `https://a.example/x?r=${u}`, (u: string) => `https://a.example/r/${u}`, (u: string) => `https://a.example/x?r=y,${u}`];
    for (const login of logins) for (const [i, one] of around.entries()) {
      const at = one(login);
      expect(addressWithoutLogin(at), at).toBe("[removed]");
      expect(publicAsk({ askId: "q", kind: "auth", authConfig: { scheme: "x", tokenUrl: at } }).authConfig, at).toEqual({ scheme: "x", tokenUrl: "[removed]" });
      // In a text a raw blank ends an address. An escaped one doesn't, but in a path it can't be told from a text either.
      if (i < 3 && !(i === 1 && /me\.you|1234/.test(login))) expect(JSON.stringify(withoutLogins(`See ${at} please`)), at).not.toContain("secret");
    }
  });
  it("an address with an e-mail address in it stays, also one inside of another", () => {
    const e = encodeURIComponent;
    for (const at of [
      "https://a.example/auth?client_id=x&login_hint=me@c.example", `https://a.example/auth?r=${e("https://b.example/cb?u=me@c.example")}`, `https://a.example/auth?r=${e("https://b.example")}&login_hint=me%40c.example`,
      `https://a.example/auth?state=${e("https://b.example|me@c.example")}`, `https://a.example/auth?state=${e("r=https://b.example&u=me@c.example")}`, `https://a.example/auth?claims=${e('{"iss":"https://b.example","email":"me@c.example"}')}`,
      `https://a.example/auth?scope=${e("https://b.example/one https://b.example/two")}&login_hint=me@c.example`, `https://a.example/a b?r=${e("https://b.example")}&u=me@c.example`, "https://a.example/@me", "me@c.example", "/cb?u=me@c.example",
    ]) {
      expect(addressWithoutLogin(at)).toBe(at);
      // A message that is filled in already.
      expect(withoutLogins(`https://a.example/?t=${e(`see ${at} or mail me@c.example`)}`)).toBe(`https://a.example/?t=${e(`see ${at} or mail me@c.example`)}`);
      for (const text of [`See ${at} please`, `See ${at}, or ${e("https://b.example/x")} and ${e("u=me@c.example")}`]) expect(withoutLogins(text)).toBe(text);
    }
  });
  it("what an app puts of its own into a sign-in link stays, also an id with a mail address", () => {
    const e = encodeURIComponent;
    const authConfig = (at: string) => ({ scheme: "x", authorizationUrl: at });
    for (const own of ["chat-1:me@a.example", "42:me@mail.a.example", "app:chat-1:me@a.example"]) for (const name of ["state", "nonce", "login_hint", "RelayState", "acr_values", "audience", "resource"]) {
      for (const at of [`https://login.example/auth?client_id=x&${name}=${own}`, `https://login.example/auth?${name}=${e(own)}&scope=openid`, `https://login.example/auth?${name}=${e(e(own))}`, `https://login.example/auth#${name}=${e(own)}`, `https://login.example/auth?redirect_uri=${e(`https://b.example/cb?${name}=${e(own)}`)}`]) {
        expect(addressWithoutLogin(at, { signIn: true })).toBe(at);
        expect(addressWithoutLogin(at)).toBe("[removed]"); // only in the link that a person opens
        expect(publicAsk({ askId: "q", kind: "auth", authConfig: authConfig(at) } as AgPausedAsk).authConfig).toEqual(authConfig(at));
      }
      // An address with a login goes, wherever it stands.
      for (const at of [`https://login.example/auth?${name}=${e("https://me:secret@b.example")}`, `https://me:secret@login.example/auth?${name}=${e(own)}`, `https://login.example/auth?${name}=${e("me:secret@b.example/x?u=me@c.example")}`]) expect(addressWithoutLogin(at, { signIn: true })).toBe("[removed]");
    }
  });
  it("an escape of four digits is no sign: it stays, and hides nothing after it", () => {
    for (const at of ["https://a.example/?u=me%u0040b.example&x=%3A", "https://a.example/?u=https%3A//me%u0040b.example"]) expect(addressWithoutLogin(at)).toBe(at);
    expect(addressWithoutLogin("https://a.example/?a=%u0041&u=https%3A//me%3Asecret%40b.example")).toBe("[removed]");
  });
  it("a sign-in's address is an address and no text, whatever blanks it has", () => {
    for (const at of ["https://me.you: secret@b.example", "https://me.you :secret@b.example", "https://me:1234 5@b.example", "https://m e@b.example"]) {
      expect(publicAsk({ askId: "q", kind: "auth", authConfig: { scheme: "x", authorizationUrl: at, tokenUrl: at, audience: "https://c.example" } }).authConfig).toEqual({ scheme: "x", authorizationUrl: "[removed]", tokenUrl: "[removed]", audience: "https://c.example" });
    }
  });
  it("a login takes only its own address out of a text", () => {
    const read = (message: string): string | undefined => publicAsk({ askId: "q", kind: "form", message } as AgPausedAsk).message;
    expect(read("(https://a.example),https://me:secret@b.example")).toBe("(https://a.example),[removed]");
    expect(read('{"a":"https://me:secret@a.example","b":"https://b.example"}')).toBe('{"a":"[removed]","b":"https://b.example"}');
    expect(read("a https:\\\\me:secret@a.example\\x b")).toBe("a [removed] b");
    expect(read("https://a.example\nme@b.example")).toBe("https://a.example\nme@b.example");
    expect(read("http://a.example see @me")).toBe("http://a.example see @me");
  });
  it("reading a question twice changes nothing more", () => {
    for (const at of ["https://:@a.example/", "https://me:secret@a.example/", "https://a.example/?next=https://me:secret@b.example/", `https://a.example/?next=${encodeURIComponent("https://me:secret@b.example/")}`, "//me:secret@a.example"]) {
      const once = publicAsk({ askId: "q", kind: "url", url: at, message: `Open ${at} now`, metadata: { at, [at]: 1 } });
      expect(publicAsk(once)).toEqual(once);
    }
  });
  it("texts that hold no login stay", () => {
    const metadata = { a: "https://a.example/@me", b: "git@git.example:a/b", c: "@scope/pkg@1.2.3", d: "mailto:me@a.example", e: "me@a.example\nyou@a.example" };
    expect(publicAsk({ askId: "q", kind: "form", metadata }).metadata).toEqual(metadata);
  });
  it("a login that only `URL` can see goes, too", () => {
    expect(publicAsk({ askId: "q", kind: "auth", authConfig: { scheme: "x", tokenUrl: "https:/\\me:secret@a.example/t", authorizationUrl: "\nhttps://me:secret@a.example/t" } })).toEqual({ askId: "q", kind: "auth", authConfig: { scheme: "x", tokenUrl: "[removed]", authorizationUrl: "[removed]" } });
  });
  it("two names that become the same are numbered, and nothing is lost", () => {
    const url = "app://x";
    expect(publicAsk(ask(url, { metadata: { [url]: 1, [` ${url}`]: 2, "[removed]": 3, "https://me:pw@a.example": 4, plain: 5 } })).metadata).toEqual({ "[removed] 2": 1, " [removed]": 2, "[removed]": 3, "[removed] 3": 4, plain: 5 });
  });
  it("never throws, and leaves out what can't be read", () => {
    const odd = { askId: "q", kind: "url", get url(): string { throw new Error("planted"); }, metadata: { a: 1, get b(): string { throw new Error("planted"); } } };
    expect(publicAsk(odd)).toEqual({ askId: "q", kind: "url", metadata: { a: 1 } });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(publicAsk(proxy)).toEqual({});
    expect(AgPausedAsk.safeParse(publicAsk(proxy)).success).toBe(false);
    let deep: unknown = "app://x";
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(JSON.stringify(publicAsk({ askId: "q", kind: "url", url: "app://x", metadata: { deep } }))).not.toContain("app://x");
  });
  it("an event of the question is read like the question", () => {
    const event = { type: "hitl.ask", seq: 3, turnId: "app://x", messageId: "app://x", ...ask("app://x", { message: "app://x" }) };
    expect(publicAsk(event)).toEqual({ type: "hitl.ask", seq: 3, turnId: "app://x", messageId: "app://x", askId: "q", kind: "url", message: "[removed]" });
  });
  it("changes nothing of what it was given, and carries no odd member over", () => {
    const metadata = JSON.parse('{"__proto__":{"at":"app://x"},"a":"app://x"}') as { [k: string]: JsonValue };
    const one = ask("app://x", { metadata });
    const before = JSON.stringify(one);
    expect(({} as { at?: unknown }).at).toBeUndefined();
    expect(JSON.stringify(publicAsk(one))).not.toContain("app://x");
    expect(JSON.stringify(one)).toBe(before);
  });
  it("a question that an app reports is read the same way", () => {
    expect(readHostReport({ type: HOST_ASK, ask: { askId: "q", kind: "url", url: "javascript:x", message: "Open javascript:x" } })).toEqual({ type: HOST_ASK, ask: { askId: "q", kind: "url", message: "Open [removed]" } });
    expect(readHostReport({ type: HOST_ASK, ask: { askId: "q", kind: "url", url: "https://a.example/" } })).toEqual({ type: HOST_ASK, ask: { askId: "q", kind: "url", url: "https://a.example/" } });
  });
});
