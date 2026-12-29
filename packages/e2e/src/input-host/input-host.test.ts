import { describe, expect, it } from "vitest";
import { GROUPS } from "./cases.js";
import { FAULTS, type Fault } from "./names.js";

describe("a sample host for the input side", () => {
  for (const { name, cases } of GROUPS) {
    describe(name, () => {
      for (const one of cases) {
        it(one.name, () => one.run([]));
        for (const [fault, harm] of one.finds) {
          const faults: Fault[] = Array.isArray(fault) ? fault : [fault];
          it(`${one.name} | finds a host that ${faults.join(" and ")}`, () => {
            expect(() => one.run(faults)).toThrow(harm);
          });
        }
      }
    });
  }

  it("has a control for every case: a fault that it finds", () => {
    expect(GROUPS.flatMap(({ cases }) => cases.filter((one) => one.finds.length === 0).map((one) => one.name))).toEqual([]);
  });

  it("finds every fault alone, but for one that another rule hides", () => {
    const alone = new Set(GROUPS.flatMap(({ cases }) => cases.flatMap((one) => one.finds.flatMap(([fault]) => (Array.isArray(fault) ? [] : [fault])))));
    // Why this one can't be seen alone is said at the case that breaks both rules.
    expect(FAULTS.filter((fault) => !alone.has(fault))).toEqual(["keeps a message's record only while the run runs"]);
  });

  it("has a case for every fault", () => {
    const found = new Set(GROUPS.flatMap(({ cases }) => cases.flatMap((one) => one.finds.flatMap(([fault]) => fault))));
    expect(FAULTS.filter((fault) => !found.has(fault))).toEqual([]);
  });
});
