/** The time that reading an address takes grows with its length, not with the square of it, whatever mark it repeats. */
import { describe, expect, it } from "vitest";
import { addressWithoutLogin, withoutLogins } from "./address-login.js";

const MARKS = [...` !"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~\n`, "|;", ",(", "a,", "a;", "a|", "@,", "a:", ":/", "a%3A", ",a:", "a.", "http:", "https:,"];
const best = (run: () => unknown): number =>
  Math.min(...Array.from({ length: 3 }, () => {
    const from = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(from);
    return (user + system) / 1000;
  }));

describe("a text with a long run of one mark, and an address in it", { timeout: 240_000 }, () => {
  it.each(MARKS)("%j", (mark) => {
    for (const first of ["me@b.example ", "https://a.example/?x=me@b.example"])
      for (const read of [withoutLogins, addressWithoutLogin]) {
        const time = (n: number): number => best(() => read(first + mark.repeat(n)));
        expect(time(64_000), first).toBeLessThan(20 * time(8_000) + 40); // eight times as long
      }
  });
});
