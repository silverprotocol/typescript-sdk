// The addresses that Google or the model names: a source, a citation, a file. A client opens them, so they stay links.
import { Reducer } from "@silverprotocol/core";
import { expect, it } from "vitest";
import { type AdkNormalizerOptions, createAdkNormalizer } from "./index.js";

const SECRET = ["Mango", "7x2"].join("");
const event = (parts: unknown[], more: object = {}) => ({ id: "e1", invocationId: "i1", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
const source = (chunk: object) => event([{ text: "Hello" }], { groundingMetadata: { groundingChunks: [chunk] } });
function read(native: unknown, options: AdkNormalizerOptions = {}): string {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true, ...options });
  const events = [native, { type: "__host_complete__" }].flatMap((one) => n.push(one as never));
  const reader = new Reducer();
  for (const one of events) reader.push(one);
  expect(reader.needsResync).toBe(false);
  return JSON.stringify(events);
}

const PLACES: [string, (address: string) => unknown, AdkNormalizerOptions?][] = [
  ["a page of a web search", (uri) => source({ web: { uri, title: "t" } })],
  ["a citation", (uri) => event([{ text: "Hello" }], { citationMetadata: { citations: [{ startIndex: 0, endIndex: 5, uri, title: "t" }] } })],
  ["a file", (fileUri) => event([{ fileData: { fileUri, mimeType: "image/png" } }])],
  ["a place on the map", (uri) => source({ maps: { uri, title: "t", placeId: "p" } })],
  ["the page of a picture", (sourceUri) => source({ image: { sourceUri, title: "t" } })],
  ["a picture", (imageUri) => source({ image: { sourceUri: "https://b.example/", imageUri, title: "t" } })],
  ["a document of your own, if its address goes out", (uri) => source({ retrievedContext: { uri, title: "t" } }), { carryDocumentAddress: true }],
];

it.each(PLACES)("%s: a login in the address doesn't go out, and a mark stands in its place", (_, native, options) => {
  const out = read(native(`https://me:${SECRET}@a.example/doc?x=1#p`), options);
  expect(out).not.toContain(SECRET);
  expect(out).toContain('"https://[removed]@a.example/doc?x=1#p"');
});
it.each(PLACES)("%s: an address without a login goes out letter for letter", (_, native, options) => {
  for (const address of ["https://a.example/me@b.example?q=A%20b", "HTTPS://A.example", "https://a.example/?mail=me%40b.example"]) expect(read(native(address), options)).toContain(JSON.stringify(address));
});
const SIGNED = "https://s.example/a.png?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20270101&X-Amz-Signature=0123456789abcdef0123456789abcdef";
it.each(PLACES)("%s: a known key in the address doesn't go out, and a signed link stays whole", (_, native, options) => {
  const key = ["sk", "abcdefghijklmnopqrstuvwx1234567890"].join("-");
  expect(read(native(`https://a.example/doc?api_key=${key}&x=1`), options)).not.toContain(key);
  expect(read(native(SIGNED), options)).toContain(JSON.stringify(SIGNED));
});

const TITLES: [string, (title: string) => unknown][] = [
  ["a page of a web search", (title) => source({ web: { uri: "https://a.example/", title } })],
  ["a citation", (title) => event([{ text: "Hello" }], { citationMetadata: { citations: [{ startIndex: 0, endIndex: 5, uri: "https://a.example/", title }] } })],
  ["a file with an address", (displayName) => event([{ fileData: { fileUri: "https://a.example/f", mimeType: "image/png", displayName } }])],
  ["a picture in the answer", (displayName) => event([{ inlineData: { data: "AA==", mimeType: "image/png", displayName } }])],
  ["a file in the answer", (displayName) => event([{ inlineData: { data: "AA==", mimeType: "application/pdf", displayName } }])],
  ["a document of your own", (title) => source({ retrievedContext: { uri: "https://a.example/", title } })],
];
it.each(TITLES)("the title of %s: if it is an address, a login in it doesn't go out", (_, native) => {
  const out = read(native(`https://me:${SECRET}@a.example/plan.pdf`));
  expect(out).not.toContain(SECRET);
  expect(out).toContain('"https://[removed]@a.example/plan.pdf"');
});
it.each(TITLES)("the title of %s: words stay word for word", (_, native) => {
  for (const title of ["Note: ask me@a.example", "https://a.example/plan.pdf (page 3)", "gs://bucket/me@b/plan.pdf", "Plan A"]) expect(read(native(title))).toContain(JSON.stringify(title));
});

it("Google's own pointer to a page that its search found goes out letter for letter", () => {
  const token = `AUZIYQ${"aB3-_".repeat(20)}rk_${"Zx9Lm4Qp".repeat(5)}-36TZV`;
  for (const uri of [`https://vertexaisearch.cloud.google.com/grounding-api-redirect/${token}`, `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${token}==`, `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${token}%3D`])
    for (const native of [source({ web: { uri, title: uri } }), event([{ text: "Hello" }], { citationMetadata: { citations: [{ startIndex: 0, endIndex: 5, uri, title: uri }] } })]) expect(read(native).split(JSON.stringify(uri))).toHaveLength(3);
});
it("only Google's pointer alone: with a login, or with anything after the token, an address is read as any other", () => {
  const path = "vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
  for (const uri of [`https://me:${SECRET}@${path}`, `https://${path}?to=https://me:${SECRET}@a.example/`, `https://${path}/https://me:${SECRET}@a.example/`]) expect(read(source({ web: { uri, title: "t" } }))).not.toContain(SECRET);
});
it("a title that only repeats the address beside it loses what the address loses", () => {
  for (const address of [`https:/me:${SECRET}@b.example/p`, `https://me:a ${SECRET}@b.example/p`]) {
    const natives = [source({ web: { uri: address, title: address } }), event([{ text: "Hello" }], { citationMetadata: { citations: [{ startIndex: 0, endIndex: 5, uri: address, title: address }] } }), event([{ fileData: { fileUri: address, mimeType: "image/png", displayName: address } }])];
    for (const native of natives) expect(read(native)).not.toContain(SECRET);
  }
});
it("the address of a stored file stays as it is", () => {
  expect(read(event([{ fileData: { fileUri: "gs://bucket/me@b/file.pdf", mimeType: "application/pdf" } }]))).toContain('"gs://bucket/me@b/file.pdf"');
});
