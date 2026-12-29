import { describe, expect, it } from "vitest";
import { Remembered } from "./remembered.js";

/** Numbers that look random and are the same in each run. */
function dice(seed: number): () => number {
  let s = seed;
  return () => (s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
}

describe("what the assembler remembers", () => {
  it("answers like a plain map, with states kept and restored at any time", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const roll = dice(seed);
      let mine = new Remembered<number>();
      let plain = new Map<string, number>();
      const states: [ReturnType<typeof mine.share>, Map<string, number>][] = [];
      for (let i = 0; i < 2_000; i++) {
        const r = roll();
        if (r < 0.6) {
          const key = `k${Math.floor(roll() * 700)}`;
          mine.set(key, i);
          plain.set(key, i);
        } else if (r < 0.97) states.push([mine.share(), new Map(plain)]);
        else if (states.length > 0) {
          const [state, was] = states[Math.floor(roll() * states.length)]!;
          mine = new Remembered(undefined, state);
          plain = new Map(was);
        }
      }
      for (const [state, was] of [...states, [mine.share(), plain] as const]) {
        const read = new Remembered(undefined, state);
        for (let k = 0; k < 700; k++) if (read.get(`k${k}`) !== was.get(`k${k}`)) expect.fail(`seed ${seed}, k${k}`);
      }
    }
  });

  it("keeps at least the newest, and little more, with and without states in between", () => {
    for (const every of [0, 1, 7]) {
      const all = new Remembered<number>(5_000);
      for (let i = 0; i < 40_000; i++) {
        all.set(`k${i}`, i);
        if (every > 0 && i % every === 0) all.share();
        if (i === 4_999) expect(all.forgot).toBe(false);
      }
      for (let i = 35_000; i < 40_000; i++) expect(all.get(`k${i}`)).toBe(i);
      const { size, layers } = all.share();
      expect([size <= 7_000, all.forgot, all.get("k30000"), layers.length < 25]).toEqual([true, true, undefined, true]);
    }
  });

  it("without a limit nothing goes, and the layers stay few", () => {
    const all = new Remembered<number>();
    for (let i = 0; i < 50_000; i++) {
      all.set(`k${i}`, i);
      all.share();
    }
    expect([all.get("k0"), all.get("k49999"), all.share().size, all.forgot, all.share().layers.length < 25]).toEqual([0, 49_999, 50_000, false, true]);
  });
});
