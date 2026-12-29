/**
 * file-change.ts: which lines Claude Code's `Edit` or `Write` changed, read from what the SDK gives beside the call's
 * result. Only that: never the file as it was before.
 */
import { type JsonValue, UnsupportedOptionError } from "@silverprotocol/core";

type Json = { readonly [k: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** A longer change goes out by its size alone. */
export const MOST_BYTES = 64 * 1024;

/** A slip of the pen, which would leave the option off without a word. */
const LIKE_IT = /^files?[-_]?changes?$/i;
/** The option's value, checked: a word such as "false" must not turn it on, and nor must a value that the app did not give itself. */
export function checkFileChanges(options: { readonly fileChanges?: unknown }): boolean {
  for (const name in options) {
    if (LIKE_IT.test(name) && name !== "fileChanges") throw new UnsupportedOptionError(name, "nothing, there is no such option. It is called fileChanges");
  }
  const fileChanges = Object.hasOwn(options, "fileChanges") ? options.fileChanges : undefined;
  if (fileChanges === undefined || typeof fileChanges === "boolean") return fileChanges === true;
  throw new UnsupportedOptionError("fileChanges", "true or false");
}

const isCount = (v: JsonValue | undefined): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isPiece = (v: JsonValue): boolean =>
  isObject(v) && [v["oldStart"], v["oldLines"], v["newStart"], v["newLines"]].every(isCount) && Array.isArray(v["lines"]) && v["lines"].every((line) => typeof line === "string");

/**
 * The change in the data beside a successful result; undefined where there is none. It is known by its members, not by the
 * tool's name: a call that a person approved after a restart has no name in that run. What an MCP tool gives stands under
 * members of its own there, so it can't pass for a change.
 */
export function fileChange(data: Json): { readonly patch: readonly JsonValue[] } | "malformed" | undefined {
  const patch = data["structuredPatch"];
  if (patch === undefined || typeof data["filePath"] !== "string") return undefined;
  // Claude Code holds such an edit for a review: the file has not changed.
  if (data["staged"] === true) return undefined;
  if (!Array.isArray(patch) || !patch.every(isPiece)) return "malformed";
  return patch.length === 0 ? undefined : { patch };
}

/** What of a change goes out: all of it, or its size in bytes. */
export function sized(patch: JsonValue): JsonValue {
  const bytes = new TextEncoder().encode(JSON.stringify(patch)).length;
  return bytes > MOST_BYTES ? { omittedBytes: bytes } : { patch };
}
