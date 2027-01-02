/** A link that goes out: read as a text, and what opens it stays. */
import { describe, expect, it } from "vitest";
import { publicErrorText } from "./error-text.js";
import { isLink, publicLink, publicTitle } from "./public-link.js";

const secret = ["Mango", "7x2"].join("");
const key = ["sk-proj-AbCdEf12345", "67890abcdEFGHij"].join("");
const MARKS = ["page_token", "pageToken", "next_page_token", "nextPageToken", "next-page-token", "prevPageToken", "start_page_token", "sync_token", "nextSyncToken", "continuationToken", "cursor_token", "NextToken"];
const SIGNED = [
  "https://a.example/my%20file.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20270101%2Feu%2Fs3%2Faws4_request&X-Amz-Signature=0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "https://a.example/b.pdf?X-Goog-Credential=app%40p.example&X-Goog-Signature=0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "https://a.example/f?sv=2024-01-01&sr=b&sig=0a1b2c3d4e5f60718293a4b5c6d7e8f9%3D",
];

describe("publicLink", () => {
  it.each([
    ...SIGNED,
    ...MARKS.map((name) => `https://a.example/list?page=2&${name}=aB3x%2Fy%3D%3D&limit=5#top`),
    "https://teams.example/l/channel/19:abc@thread.tacv2/General?groupId=1", "https://git.example/g/p/a.ts#L1:5@x.example", "https://a.example/?q=from:ann@b.example", "https://a.example/@me/1", "HTTPS://A.example/x y", "https://é.example/é",
    "mailto:me@a.example?subject=Hi: there", "cid:image001.png@01DA1234.5678ABCD", "npm:react@18.2.0", "git@a.example:org/repo.git", "myapp://invite?at=12:30&email=me@a.example", "/wiki/A#b", "plan.pdf", "",
  ])("leaves one without a login or a key letter for letter: %j", (link) => expect(publicLink(link)).toBe(link));
  it("takes a login and a key out, and leaves their mark", () => {
    expect(publicLink(`https://me:${secret}@a.example/x?a=1#b`)).toBe("https://[removed]@a.example/x?a=1#b");
    expect(publicLink(`https://a.example/x?a=1&api_key=${secret}123&b=2`)).toBe("https://a.example/x?a=1&api_key=[removed]&b=2");
    for (const link of [`https://a.example/p/https://me:${secret}#${secret}@b.example`, `https://a.example/x?q=${key}`, `https://a.example/x/${"Ab3".repeat(40)}-${key}`, `https://me:${secret}@a.example/\n${key}`, `https://a.example/?fb_page_token=${secret}123`]) {
      const read = publicLink(link);
      expect([read, read.includes(secret) || read.includes(key)]).toEqual([publicErrorText(link), false]);
      expect(publicLink(read)).toBe(read);
    }
  });
  it("spares nothing beside what opens the link, and no key in its place", () => {
    const token = `eyJhbGciOiJIUzI1NiJ9.eyJ${"aB3dE5gH7j".repeat(5)}.${"kL9mN1pQ2r".repeat(9)}`;
    for (const link of SIGNED)
      for (const other of [`&api_key=${secret}123`, `&password=${secret}9`, `&u=https://me:${secret}@b.example/`, `#access_token=${secret}123`, `&q=${key}`, ` failed, password: ${secret}9`, `\n${key}`, `&x=${token}`]) {
        const read = publicLink(link + other);
        expect([other, read.startsWith(link), /Mango7x2|AbCdEf12345|kL9mN1/.test(read)]).toEqual([other, true, false]);
      }
    for (const name of [...MARKS, "sig", "signature", "X-Amz-Security-Token"])
      for (const value of [key, token, `me%3A${secret}%40b.example`, `https://me:${secret}@b.example`]) expect([name, /Mango7x2|AbCdEf12345|kL9mN1/.test(publicLink(`https://a.example/x?${name}=${value}`))]).toEqual([name, false]);
  });
  it("keeps the key id of a signed link to a file, and takes it out anywhere else", () => {
    const id = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    for (const query of [`AWSAccessKeyId=${id}&Expires=1900000000&Signature=aB%2F3%3D`, `Signature=aB%2F3%3D&Expires=1900000000&AWSAccessKeyId=${id}`]) {
      const link = `https://bucket.a.example/f.pdf?${query}`;
      expect([publicLink(link), publicLink(`${link}#page=2`), publicErrorText(link).includes(id)]).toEqual([link, `${link}#page=2`, false]);
    }
    for (const other of [`?AWSAccessKeyId=${id}`, `?AWSAccessKeyId=${id}&Expires=1`, `?AWSAccessKeyId=${id}&Signature=`, `?AWSAccessKeyId=${id}#Signature=abc`, `?AWSAccessKeyId=${id} ?Signature=abc`, `?key_id=${id}&Signature=abc`, `/${id}?Signature=abc`, `?AWSAccessKeyId=${id}x${secret}&Signature=abc`])
      expect([other, publicLink(`https://a.example/f${other}`).includes(id)]).toEqual([other, false]);
  });
  it("keeps what opens a link whatever signs stand in it, and nobody can write the place of it", () => {
    const signs = ["~0~", "~1~", "~12~", "~", "\u001b[0m", "\ue000", "\ue0000\ue000", "\ue001", "%EE%80%800%EE%80%80", "[removed]"];
    for (const sign of signs.filter((one) => !/[\u001b[]/.test(one)))
      for (const link of [`https://a.example/x${sign}?Signature=ab${sign}cd&Key-Pair-Id=K1`, `https://a.example/list${sign}?q=${sign}&next_page_token=aB3`, `https://a.example/a.${sign}?X-Amz-Signature=0a1b2c3d${sign}#${sign}`]) expect(publicLink(link)).toBe(link);
    const all = Array.from({ length: 0xf8ff - 0xe000 + 1 }, (_, i) => String.fromCharCode(0xe000 + i)).join("");
    for (const sign of [...signs, "~\u001b[0m0~", "\ue0000\u001b[0m\ue000", all])
      for (const link of [`https://me:${secret}@a.example/${sign}?sig=abc&u=${sign}`, `https://a.example/?sig=abc&api_key=${secret}123&x=${sign}`, `https://a.example/?sig=${secret}%40&password=${secret}9&sig=${sign}`.replace(`${secret}%40`, "abc")]) expect([sign.length, publicLink(link).includes(secret)]).toEqual([sign.length, false]);
  });
  it("doesn't throw for a link that nobody can have, and reads it in no time", () => {
    for (const unit of ["a", ".", "a.", "1", "-", "%41", "/", "@", ":", "&", "a:b@", "//a:", "&sig=a", "?sig=", "?page_token=a", "&next_page_token=", "?X-Amz-Signature=ab", "&AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE"])
      for (const [begin, end] of [["https://a.example/", ""], ["https://me:x@", ""], ["", ""], ["https://a.example/", "@b"], ["https://a.example/", ":"]] as const) {
        const link = begin + unit.repeat(Math.ceil(1_000_000 / unit.length)) + end;
        const since = process.cpuUsage();
        expect(typeof publicLink(link) + typeof publicTitle(link) + typeof isLink(link)).toBe("stringstringboolean");
        const { user } = process.cpuUsage(since);
        expect([unit, begin, user < 4_000_000]).toEqual([unit, begin, true]);
      }
  });
});

describe("publicTitle", () => {
  it.each([`https://me:${secret}@a.example/plan.pdf`, `https://a.example/x?api_key=${secret}123`, ` https:/me:${secret}@a.example/x`, `//me:${secret}@a.example/x`, SIGNED[0]!])("is read as a link if it's nothing else: %j", (title) => {
    expect(publicTitle(title)).toBe(publicLink(title));
    expect(publicTitle(title)).not.toContain(secret);
  });
  it.each([`https://me:${secret}@a.example/plan.pdf (page 3)`, "Note: ask me@a.example", "A: B @ C", "plan.pdf", "12:30@hall", "Re:me", "npm:react@18.2.0", "std::vector@x", " https://a.example/x", "https: what it is", ""])("stays word for word: %j", (title) => expect(publicTitle(title)).toBe(title));
});

it("isLink", () => {
  const values = ["https://a.example/x", "gs://bucket/plan.pdf", "//me:x@a.example/x", "https:a.example", "https://a.example/plan.pdf (page 3)", "plan.pdf", "12:30@hall", ""];
  expect(values.map((value) => isLink(value))).toEqual([true, true, true, true, false, false, false, false]);
  expect([isLink(5, "url"), isLink(undefined), isLink({}, "link")]).toEqual([false, false, false]);
  const names = ["url", "image_url", "sourceUri", "imageURL", "href", "link", "title", "curl", "blink", "urls"];
  expect(names.map((name) => isLink("x y", name))).toEqual([true, true, true, true, true, true, false, false, false, false]);
});

it("a link without a password stays, however long and whatever stands in its query", () => {
  const links = [
    "https://accounts.example.com/o?redirect_uri=https://app.example.com/&scope=read:user&login=ann@a.example", "https://share.example.com/s?u=https://docs.example.com/a/&title=Plan:Q3&to=team@a.example",
    "https://a.example/?u=//b.example&user[email]=me@c.example", "https://a.example/?next=https%3A%2F%2Fb.example%2F%3Fcc%3Dme%2540c.example", "https://a.example/@ann/post?at=12:30@hall#a@b",
    "//cdn.example.com/a@2x.png", "/cb?r=/@ann", `https://a.example/?${"to=ann@b.example&".repeat(20_000)}x=1`,
  ];
  for (const link of links) expect(publicLink(link) === link, link.slice(0, 90)).toBe(true);
});
