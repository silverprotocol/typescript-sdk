/** `PACKAGE` of core and of every framework package is what its package.json says: a release that forgets the constant fails here. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "@silverprotocol/core";
import * as claude from "@silverprotocol/claude-agent-sdk";
import * as adk from "@silverprotocol/google-adk";
import * as openai from "@silverprotocol/openai-agents";
import * as pi from "@silverprotocol/pi";
import * as vercel from "@silverprotocol/vercel-ai";

const PACKAGES = join(import.meta.dirname, "..", "..");
const said: { [folder: string]: { PACKAGE: { readonly name: string; readonly version: string } } } = { core, "claude-agent-sdk": claude, "google-adk": adk, "openai-agents": openai, pi, "vercel-ai": vercel };

describe("the package a stored message can name", () => {
  it("core and every framework package say one", () => {
    const packages = readdirSync(PACKAGES).filter((folder) => existsSync(join(PACKAGES, folder, "package.json")) && !["richtext", "e2e"].includes(folder));
    expect(Object.keys(said).sort()).toEqual(packages.sort());
  });
  it.each(Object.entries(said))("%s", (folder, { PACKAGE }) => {
    const { name, version } = JSON.parse(readFileSync(join(PACKAGES, folder, "package.json"), "utf8")) as { name: string; version: string };
    expect(PACKAGE).toEqual({ name, version });
    expect(Object.isFrozen(PACKAGE)).toBe(true);
  });
});
