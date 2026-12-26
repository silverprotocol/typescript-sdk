/**
 * Three attacks on the folder check while the tool runs: a program swaps a folder for a
 * link to another one, a file for a second name of an outside file, or both a folder and
 * the file in it.
 *
 * Beside the example runs a control that checks the path and not the opened file. It has
 * to lose, or the run shows nothing and is skipped. The example may lose only a small part
 * of what the control loses: whether an attack wins depends on how busy the machine is,
 * so a test of a few seconds can't say "never". It notices when the check is gone. It
 * does not notice a check that is a little weaker.
 *
 * Measured for that, on Linux 7.0, 20 minutes for each, on four cores that eight attacks
 * kept busy. Reads that came from outside, with Node 22 and 24:
 *   check of the path alone:        file 402,119 and 428,834; both 257,634 and 281,690
 *   without waiting for a removal:  file 567 and 617;         both 541 and 753
 *   this version:                   none, in about 3 million calls each
 * The folder alone won only against the check of the path. SHARE_FILE_RACE_SECONDS=1200
 * repeats it. A test of 5 seconds had been green many times before one release run lost.
 *
 * Only on Linux: elsewhere the example can't tell where an opened file really is, and
 * says so.
 */
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { createShareFile } from "./share-file.js";

const SWAPS: Record<string, string[]> = {
  "a folder for a link": [`fs.renameSync(run + "/out", run + "/aside"); fs.symlinkSync(outside, run + "/out"); fs.unlinkSync(run + "/out"); fs.renameSync(run + "/aside", run + "/out");`],
  "a file for a hard link": [`fs.renameSync(run + "/out/data.csv", run + "/aside.csv"); fs.linkSync(outside + "/data.csv", run + "/out/data.csv"); fs.unlinkSync(run + "/out/data.csv"); fs.renameSync(run + "/aside.csv", run + "/out/data.csv");`],
  "a folder and the file in it": [
    `const at = "/proc/self/fd/" + bad + "/data.csv"; fs.linkSync(outside + "/data.csv", at); fs.unlinkSync(at);`,
    `fs.renameSync(run + "/out", run + "/aside"); fs.renameSync(run + "/bad", run + "/out"); fs.renameSync(run + "/out", run + "/bad"); fs.renameSync(run + "/aside", run + "/out");`,
  ],
};

async function attack(create: typeof createShareFile, swap: string[], milliseconds: number): Promise<{ inside: number; outside: number; refused: number }> {
  const base = await mkdtemp(join(tmpdir(), "sp-share-race-"));
  const [run, outside] = [join(base, "run"), join(base, "outside")];
  await mkdir(join(run, "out"), { recursive: true });
  await mkdir(outside);
  await mkdir(join(run, "bad"));
  await writeFile(join(run, "out", "data.csv"), "inside");
  await writeFile(join(outside, "data.csv"), "outside");
  const seen = { inside: 0, outside: 0, refused: 0 };
  const storage = { put: async (_file: unknown, bytes: Uint8Array) => void seen[new TextDecoder().decode(bytes) === "inside" ? "inside" : "outside"]++, link: async () => "" };
  const files = { add: async () => {}, get: async () => undefined };
  const bad = await open(join(run, "bad"), constants.O_RDONLY | constants.O_DIRECTORY);
  const workers = swap.map((step) => new Worker(`const fs = require("fs"); const { run, outside, bad } = require("worker_threads").workerData; for (;;) try { ${step} } catch {}`, { eval: true, workerData: { run, outside, bad: bad.fd } }));
  try {
    for (const end = Date.now() + milliseconds; Date.now() < end; ) {
      await create({ folder: run, conversationId: "chat-1", publicUrl: "https://app.example", storage, files })("out/data.csv").catch(() => seen.refused++);
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    await bad.close();
    await rm(base, { recursive: true, force: true });
  }
  return seen;
}

/** The control: the path is checked, then opened, and nobody looks at what was opened. */
const pathOnly: typeof createShareFile = (app) => async (asked) => {
  const root = await realpath(app.folder);
  const path = await realpath(join(root, asked));
  if (!path.startsWith(root + sep)) throw new Error("outside");
  const file = await open(path);
  try {
    await app.storage.put({ id: "", conversationId: "", name: "", mediaType: "" }, await file.readFile());
  } finally {
    await file.close();
  }
  return { url: "", name: "", mediaType: "" };
};

const SECONDS = Number(process.env["SHARE_FILE_RACE_SECONDS"] ?? 5);
for (const [name, swap] of Object.entries(SWAPS)) {
  it.runIf(process.platform === "linux")(`a program that swaps ${name} gets far less out of the example than out of a check of the path alone`, async (test) => {
    const [seen, control] = await Promise.all([attack(createShareFile, swap, SECONDS * 1000), attack(pathOnly, swap, SECONDS * 1000)]);
    console.log(`share-file, ${name}, ${SECONDS} s: example ${JSON.stringify(seen)}, control ${JSON.stringify(control)}`);
    // Without these three the swapping did not meet the calls, on a slow machine for example.
    test.skip(control.outside < 100 || seen.refused === 0 || seen.inside === 0, "the attack hardly ran, so this run shows nothing");
    expect(seen.outside).toBeLessThan(control.outside / 20);
  }, SECONDS * 1000 + 30_000);
}
