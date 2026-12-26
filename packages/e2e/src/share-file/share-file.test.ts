/** The rules of the example: which files it gives out, and to whom. */
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CannotShare, createFileRoute, createShareFile, isFileLink, type SharedFile } from "./share-file.js";

let base: string;
let folder: string;
const stored = new Map<string, { file: SharedFile; bytes: Uint8Array }>();
const storage = {
  put: async (file: SharedFile, bytes: Uint8Array) => void stored.set(file.id, { file, bytes }),
  link: async (file: SharedFile, o: { seconds: number; contentDisposition: string }) => `https://storage.example/${file.id}?for=${o.seconds}&as=${encodeURIComponent(o.contentDisposition)}`,
};
const files = { add: async () => {}, get: async (id: string) => stored.get(id)?.file };
const share = (path: string) => createShareFile({ folder, conversationId: "chat-1", publicUrl: "https://app.example", storage, files })(path);

beforeEach(async () => {
  stored.clear();
  base = await mkdtemp(join(tmpdir(), "sp-share-"));
  folder = join(base, "run-1");
  await mkdir(join(folder, "out"), { recursive: true });
  await mkdir(join(base, "run-10"));
  for (const [path, text] of [["run-1/report.pdf", "the report"], ["run-1/out/data.csv", "a,b"], ["run-10/other.pdf", "another run"], ["secret.txt", "a secret"]] as const) await writeFile(join(base, path), text);
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("which files the tool gives out", () => {
  it("shares a file of the run's folder, by a relative or a full path", async () => {
    for (const path of ["report.pdf", "./out/data.csv", "out/../report.pdf", join(folder, "report.pdf")]) {
      const shared = await share(path);
      const id = shared.url.split("/").at(-1) ?? "";
      expect(shared.url).toMatch(/^https:\/\/app\.example\/files\/[0-9a-f-]{36}$/);
      expect(stored.get(id)?.file.conversationId).toBe("chat-1");
    }
    expect([...stored.values()].map((s) => new TextDecoder().decode(s.bytes))).toEqual(["the report", "a,b", "the report", "the report"]);
  });

  it("follows a link that stays inside the folder", async () => {
    await symlink(join(folder, "report.pdf"), join(folder, "latest.pdf"));
    expect((await share("latest.pdf")).name).toBe("report.pdf");
  });

  it("refuses everything outside the folder, with one answer that names no path", async () => {
    await symlink(join(base, "secret.txt"), join(folder, "link.txt"));
    await symlink(base, join(folder, "up"));
    await symlink("../secret.txt", join(folder, "relative.txt"));
    await link(join(base, "secret.txt"), join(folder, "hard.txt"));
    await mkdir(join(folder, ".config"));
    for (const hidden of [".credentials.json", ".config/keys.json", "out/.env.txt", "gone.csv (deleted)"]) await writeFile(join(folder, hidden), "x");
    execFileSync("mkfifo", [join(folder, "pipe.txt")]);
    for (const path of ["../secret.txt", join(base, "secret.txt"), "/etc/hosts", "../run-10/other.pdf", "link.txt", "relative.txt", "up/secret.txt", "up/run-10/other.pdf", ".credentials.json", ".config/keys.json", "out/.env.txt", "gone.csv (deleted)", "hard.txt", "pipe.txt", "out", ".", "", "missing.pdf", "report.pdf\0.txt"]) {
      await expect(share(path), path).rejects.toThrow(new CannotShare("There is no such file in your folder."));
    }
    expect(stored.size).toBe(0);
  });

  // Only on Linux: elsewhere the example can't tell where an opened file really is, and says so.
  it.runIf(process.platform === "linux")("never reads outside while a folder is swapped for a link", async () => {
    await mkdir(join(base, "outside"));
    await writeFile(join(base, "outside", "data.csv"), "a secret");
    const swap = `const fs = require("fs"); const { folder, base } = require("worker_threads").workerData;
      for (;;) try { fs.renameSync(folder + "/out", folder + "/aside"); fs.symlinkSync(base + "/outside", folder + "/out"); fs.unlinkSync(folder + "/out"); fs.renameSync(folder + "/aside", folder + "/out"); } catch {}`;
    let refused = 0;
    const worker = new Worker(swap, { eval: true, workerData: { folder, base } });
    try {
      for (const end = Date.now() + 5_000; Date.now() < end; ) await share("out/data.csv").catch(() => refused++);
    } finally {
      await worker.terminate();
    }
    expect([...stored.values()].filter((s) => new TextDecoder().decode(s.bytes) !== "a,b")).toEqual([]);
    // The swapping did meet some calls, and others got through: without both, this test shows nothing.
    expect(refused).toBeGreaterThan(0);
    expect(stored.size).toBeGreaterThan(0);
  }, 30_000);

  it("refuses types that a browser runs, and files that are too large", async () => {
    for (const name of ["page.html", "drawing.svg", "script.js", "noextension", "report.pdf.html"]) {
      await writeFile(join(folder, name), "x");
      await expect(share(name), name).rejects.toThrow("Only these can be shared");
    }
    await writeFile(join(folder, "big.pdf"), "");
    await truncate(join(folder, "big.pdf"), 20 * 1024 * 1024 + 1);
    await expect(share("big.pdf")).rejects.toThrow("larger than 20 MB");
    expect(stored.size).toBe(0);
  });

  it("names no path of the server when the run's folder is missing", async () => {
    const missing = createShareFile({ folder: join(base, "no-such-run"), conversationId: "chat-1", publicUrl: "https://app.example", storage, files });
    await expect(missing("report.pdf")).rejects.toThrow(new CannotShare("There is no such file in your folder."));
  });

  it("stores no more than 20 files in one run", async () => {
    const one = createShareFile({ folder, conversationId: "chat-1", publicUrl: "https://app.example", storage, files });
    await Promise.all(Array.from({ length: 20 }, () => one("report.pdf")));
    await expect(one("report.pdf")).rejects.toThrow("Only 20 files");
    expect(stored.size).toBe(20);
  });

  it("keeps the path of an app that is not at the root of its address", async () => {
    const { url } = await createShareFile({ folder, conversationId: "chat-1", publicUrl: "https://app.example/chat/", storage, files })("report.pdf");
    expect(url).toMatch(/^https:\/\/app\.example\/chat\/files\/[0-9a-f-]{36}$/);
  });

  it("gives a name that is safe in chat text and in a header", async () => {
    await writeFile(join(folder, "a](http://evil.example)\n\"b.pdf".replaceAll("/", ":")), "x");
    const { name } = await share("a](http://evil.example)\n\"b.pdf".replaceAll("/", ":"));
    expect(name).toBe("a__http___evil.example___b.pdf");
    // Accents written as marks of their own, and scripts that need such marks.
    for (const name of ["été.pdf".normalize("NFD"), "Übersicht 1.pdf", "रिपोर्ट.pdf", "รายงานที่.pdf"]) {
      await writeFile(join(folder, name), "x");
      expect((await share(name)).name).toBe(name.normalize("NFC"));
    }
  });
});

describe("who the route gives a file to", () => {
  const members: Record<string, string[]> = { "chat-1": ["ann"] };
  const route = createFileRoute({ storage, files, maySee: async (user, chat) => members[chat]?.includes(user) === true });

  it("redirects a user who may see the conversation to a link that expires, and is never cached", async () => {
    const { url } = await share("report.pdf");
    const answer = await route(url.split("/").at(-1) ?? "", "ann");
    expect(answer.status).toBe(302);
    expect(answer.headers["location"]).toContain("for=60");
    expect(decodeURIComponent(answer.headers["location"] ?? "")).toContain("attachment; filename*=UTF-8''report.pdf");
    expect(answer.headers["cache-control"]).toBe("private, no-store");
  });

  it("answers another user as if the file did not exist, and asks an unknown one to sign in", async () => {
    const { url } = await share("report.pdf");
    const id = url.split("/").at(-1) ?? "";
    expect(await route(id, "bob")).toEqual(await route("no-such-file", "ann"));
    expect((await route(id, "bob")).status).toBe(404);
    for (const nobody of [undefined, ""]) expect((await route(id, nobody)).status).toBe(401);
    const open = createFileRoute({ storage, files, maySee: async () => true });
    expect((await open(id, "")).status).toBe(401);
  });

  it("checks again on every request", async () => {
    const { url } = await share("report.pdf");
    const id = url.split("/").at(-1) ?? "";
    expect((await route(id, "ann")).status).toBe(302);
    members["chat-1"] = [];
    expect((await route(id, "ann")).status).toBe(404);
  });
});

describe("which links a client opens", () => {
  it("only this app's files, read as a browser reads them", async () => {
    const { url } = await share("report.pdf");
    const id = url.split("/").at(-1) ?? "";
    expect(isFileLink(url, "https://app.example")).toBe(true);
    expect(isFileLink(`https://app.example/chat/files/${id}`, "https://app.example/chat")).toBe(true);
    for (const link of [`https://app.example/files/../account/delete`, `https://app.example/files/%2e%2e/account/${id}`, `https://app.example.evil.example/files/${id}`, `https://evil.example/files/${id}`, `https://app.example@evil.example/files/${id}`, `https://user:pw@app.example/files/${id}`, `http://app.example/files/${id}`, `https://app.example/pages/${id}`, `https://app.example/files/${id}/more`, `https://app.example/files/${id}?next=x`, `/files/${id}`, "javascript:alert(1)", ""]) {
      expect(isFileLink(link, "https://app.example"), link).toBe(false);
    }
  });
});
