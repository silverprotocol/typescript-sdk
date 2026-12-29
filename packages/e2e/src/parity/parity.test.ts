/**
 * One client, five frameworks: every shared scenario runs on every real engine
 * with the same scripted model, and a client that knows only AgJSON says what
 * its user would see. What differs from the expected view must be in
 * differences.json, with who can change it. An unlisted difference fails, and so
 * does a listed one that is gone.
 *
 * PARITY_WRITE=1 rewrites PARITY.md from the same data. PARITY_OUT=<file> writes
 * what the runs found: `added` is not in the list yet, `gone` is in the list and
 * no longer happens, `all` is everything.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgEvent, toWire } from "@silverprotocol/core";
import { Client } from "./client.js";
import { compare, type Difference } from "./compare.js";
import { ENGINES, type EngineName } from "./engines.js";
import { serveModel } from "./model.js";
import { SCENARIOS } from "./scenarios.js";
import { columnOf, parityTable, readDifferences, runsOn, type Listed } from "./table.js";

const DIR = import.meta.dirname;
const listed = readDifferences();
const key = (framework: string, scenario: string, d: Pick<Difference, "run" | "what" | "actual">) => JSON.stringify([framework, scenario, d.run, d.what, d.actual]);
const found: Array<{ framework: EngineName; scenario: string } & Difference> = [];

describe("one client on every framework", () => {
  for (const [framework, engine] of Object.entries(ENGINES) as Array<[EngineName, (typeof ENGINES)[EngineName]]>) {
    for (const [scenario, s] of Object.entries(SCENARIOS)) {
      if (!runsOn(framework, scenario)) continue;
      it(`${framework}: ${s.title}`, async () => {
        const model = await serveModel(s.replies, "helperReplies" in s ? s.helperReplies : undefined, "whenDone" in s ? s.whenDone : undefined);
        try {
          const runs = await engine(model.url, s.conversation);
          for (const e of runs.flat()) expect(AgEvent.safeParse(toWire(e)).success, JSON.stringify(e)).toBe(true);
          const client = new Client();
          const differences = compare(s.expected, runs.map((run) => client.receive(run)));
          found.push(...differences.map((d) => ({ framework, scenario, ...d })));
          const known = listed.flatMap((l) => l.where.filter((w) => w.scenario === scenario && columnOf(l, w) === framework).map((w) => key(framework, scenario, { run: w.run, what: l.what, actual: w.before !== undefined && l.proof !== undefined && "package" in l.proof && older(installed(l.proof.package), w.before.version) ? w.before.actual : w.actual })));
          expect(differences.map((d) => key(framework, scenario, d)).sort()).toEqual(known.sort());
        } finally {
          await model.close();
        }
      }, 60_000);
    }
  }

  it("the table in PARITY.md is up to date", () => {
    if (process.env["PARITY_OUT"] !== undefined) {
      const inList = listed.flatMap((l) => l.where.map((w) => ({ framework: columnOf(l, w), scenario: w.scenario, run: w.run, what: l.what, actual: w.actual })));
      const keyOf = (d: Pick<Difference, "run" | "what" | "actual"> & { framework: string; scenario: string }) => key(d.framework, d.scenario, d);
      const [known, now] = [new Set(inList.map(keyOf)), new Set(found.map(keyOf))];
      writeFileSync(process.env["PARITY_OUT"], JSON.stringify({ added: found.filter((d) => !known.has(keyOf(d))), gone: inList.filter((d) => !now.has(keyOf(d))), all: found }, null, 1));
    }
    const file = join(DIR, "PARITY.md");
    const table = parityTable(listed);
    if (process.env["PARITY_WRITE"] === "1") writeFileSync(file, table);
    expect(existsSync(file) ? readFileSync(file, "utf8") : "").toBe(table);
  });
});

describe("the client and the list", () => {
  it("the client names no framework, no vendor event and imports only core", () => {
    const source = readFileSync(join(DIR, "client.ts"), "utf8");
    expect(source).not.toMatch(/claude|anthropic|openai|google|adk|gemini|vercel|\bpi\b|ext\.|providerMetadata|_meta/i);
    expect([...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1])).toEqual(["@silverprotocol/core"]);
  });

  it("a framework limit is shown by a run, or by the framework's installed source", () => {
    for (const l of listed.filter((x: Listed) => x.kind === "framework limit")) {
      const { proof } = l;
      expect(proof, `${l.framework}: ${l.what}`).toBeDefined();
      if (proof === undefined || "run" in proof) continue;
      const dir = packageDir(proof.package);
      // The proof was read in the version we pin: after a new pin it has to be read again. Where a
      // newer version is forced (the nightly check), our pin still says which one it was read in.
      expect(pinOf(proof.package), proof.package).toBe(proof.version);
      if (installed(proof.package) !== proof.version) continue;
      expect(readFileSync(join(dir, proof.file), "utf8"), `${proof.package} ${proof.file}`).toContain(proof.text);
    }
  });
});

const installed = (name: string): string => (JSON.parse(readFileSync(join(packageDir(name), "package.json"), "utf8")) as { version: string }).version;

/** a < b, for plain versions. */
function older(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x!.findIndex((n, k) => n !== y![k]);
  return i >= 0 && x![i]! < y![i]!;
}

/** The version e2e pins. agents-core is published with @openai/agents, at the same version. */
function pinOf(name: string): string | undefined {
  const { devDependencies } = JSON.parse(readFileSync(join(DIR, "..", "..", "package.json"), "utf8")) as { devDependencies: Record<string, string> };
  return devDependencies[name === "@openai/agents-core" ? "@openai/agents" : name];
}

/** Where a package is installed. agents-core is a dependency of @openai/agents, so it is beside it. */
function packageDir(name: string): string {
  const modules = join(DIR, "..", "..", "node_modules");
  return name === "@openai/agents-core" ? join(realpathSync(join(modules, "@openai", "agents")), "..", "agents-core") : join(modules, name);
}
