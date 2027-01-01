/** The words of a question: no login and no known key goes out, a person sees that something stood there, and plain words stay. */
import { expect, it } from "vitest";
import { publicErrorText } from "./error-text.js";
import { publicAskText } from "./public-ask-text.js";

const secret = ["Mango", "7x2"].join("");
const key = ["sk-proj-AbCdEf12345", `67890abcdEFGHij${secret}`].join("");
const PLAIN = [
  "Pay Ann 5 EUR for the room (ref 12:30@hall)?", "Mail me@a.example: \u201chi\u201d?\n\n  - two blanks  \ttab ", "Delete https://a.example/@me/x?page=2#top?", "", " ", "Passwort \u00e4ndern?", "\u627f\u8a8d\u3057\u307e\u3059\u304b\uff1f", "Run `npm i react@18.2.0`?",
  "Sign in at https://login.example/o?client_id=abc&state=xyz123&redirect_uri=https%3A%2F%2Fa.example%2Fcb",
];

it.each(PLAIN)("plain words stay letter for letter: %j", (words) => {
  expect(publicAskText(words)).toBe(words);
});

it.each([`Pay with ${key}?`, `Use https://me:${secret}@a.example/x?`, `Send Authorization: Bearer ${key}`, `Open https://a.example/x?api_key=${secret}123?`, `Is the password: ${secret}9 right?`])("a login or a key leaves its mark: %j", (words) => {
  const out = publicAskText(words);
  expect(out).toContain("[removed]");
  expect(out).not.toContain(secret);
  expect(out.split(" ")[0]).toBe(words.split(" ")[0]);
  expect(publicAskText(out)).toBe(out);
});

it("what signs a link to a stored file stays in the words, and a login and a key beside it don't", () => {
  for (const signed of ["https://b.s3.example/my%20file.pdf?X-Amz-Credential=ID/20270101/eu/s3/aws4_request&X-Amz-Security-Token=IQoJb3JpZ2lu&X-Amz-Signature=0a1b2c3d4e5f60718293a4b5c6d7e8f9", "https://a.blob.example/c/b?sv=2024-01-01&sig=aB%2F3cD%3D", "https://g.example/b?X-Goog-Credential=app%40p.example&X-Goog-Signature=0a1b2c3d4e5f"]) {
    const words = `Do you approve this file: ${signed}?\n(also ${signed}) yes`;
    expect(publicAskText(words)).toBe(words);
    expect(publicErrorText(words)).not.toContain("0a1b2c3d4e5f");
    for (const other of [` ${key}`, `&api_key=${secret}123`, ` password: ${secret}9`, ` https://me:${secret}@a.example/`]) expect([other, publicAskText(signed + other).includes(secret), publicAskText(signed + other).startsWith(signed)]).toEqual([other, false, true]);
  }
});
