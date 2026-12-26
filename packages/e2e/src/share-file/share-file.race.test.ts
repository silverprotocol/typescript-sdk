/**
 * Two attacks on the folder check while the tool runs: a program swaps a folder for a
 * link to another one, or a file for a second name of an outside file.
 *
 * This is a guard against losing the check, not a proof that nothing gets past it. On
 * Linux with Node 22 and 24, a copy without the check of the opened file lost to both
 * attacks within seconds. With one check before reading, the second name got through
 * in one of four runs of 20 seconds, and later not once in 6 minutes. With the check
 * before and after reading, neither attack got through in 6 minutes: not beaten, but
 * the first version was not beaten in that run either.
 *
 * Only on Linux: elsewhere the example can't tell where an opened file really is, and
 * says so.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { createShareFile } from "./share-file.js";

const SWAPS = {
  "a folder for a link": `fs.renameSync(run + "/out", run + "/aside"); fs.symlinkSync(outside, run + "/out"); fs.unlinkSync(run + "/out"); fs.renameSync(run + "/aside", run + "/out");`,
  "a file for a hard link": `fs.renameSync(run + "/out/data.csv", run + "/aside.csv"); fs.linkSync(outside + "/data.csv", run + "/out/data.csv"); fs.unlinkSync(run + "/out/data.csv"); fs.renameSync(run + "/aside.csv", run + "/out/data.csv");`,
};

async function attack(create: typeof createShareFile, swap: string, milliseconds: number, runBase = tmpdir()): Promise<{ inside: number; outside: number; refused: number }> {
  const base = await mkdtemp(join(tmpdir(), "sp-share-race-"));
  const ownBase = await mkdtemp(join(runBase, "sp-share-run-"));
  const [run, outside] = [join(ownBase, "run"), join(base, "outside")];
  await mkdir(join(run, "out"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(run, "out", "data.csv"), "inside");
  await writeFile(join(outside, "data.csv"), "outside");
  const seen = { inside: 0, outside: 0, refused: 0 };
  const storage = { put: async (_file: unknown, bytes: Uint8Array) => void seen[new TextDecoder().decode(bytes) === "inside" ? "inside" : "outside"]++, link: async () => "" };
  const files = { add: async () => {}, get: async () => undefined };
  const worker = new Worker(`const fs = require("fs"); const { run, outside } = require("worker_threads").workerData; for (;;) try { ${swap} } catch {}`, { eval: true, workerData: { run, outside } });
  try {
    for (const end = Date.now() + milliseconds; Date.now() < end; ) {
      await create({ folder: run, conversationId: "chat-1", publicUrl: "https://app.example", storage, files })("out/data.csv").catch(() => seen.refused++);
    }
  } finally {
    await worker.terminate();
    await rm(base, { recursive: true, force: true });
    await rm(ownBase, { recursive: true, force: true });
  }
  return seen;
}

for (const [name, swap] of Object.entries(SWAPS)) {
  it.runIf(process.platform === "linux")(`never reads outside while a program swaps ${name}`, async () => {
    const seen = await attack(createShareFile, swap, 5_000);
    expect(seen.outside).toBe(0);
    // The swapping met some calls, and others got through: without both, this shows nothing.
    expect(seen.refused).toBeGreaterThan(0);
    expect(seen.inside).toBeGreaterThan(0);
  }, 30_000);
}
