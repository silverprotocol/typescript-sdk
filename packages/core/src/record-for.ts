/**
 * record-for.ts: stored messages for a client on an older schema revision.
 */
import { AgMessage, type JsonValue } from "./agjson.js";
import { copyJson } from "./copy-json.js";
import { type AgRecordReport, readStoredAgMessage } from "./record.js";
import { checkTargetRevision, UnsupportedRevisionError } from "./target-revision.js";
import { PACKAGE } from "./version.js";

/**
 * The package that stored a message: its exported `PACKAGE`. `"not-known"` on
 * purpose, when nobody noted it.
 *
 * @beta
 */
export type AgStoredWriter = { readonly name: string; readonly version: string } | "not-known";

/**
 * A stored message with its writer beside it. The writer is never looked for inside the message.
 *
 * @beta
 */
export interface AgStoredMessage {
  readonly message: unknown;
  readonly writer: AgStoredWriter;
}

/** @beta */
export interface AgStoredForReport extends AgRecordReport {
  /** `not-in-schema`: the target's schema does not know it, or it is damaged. `writer-not-known`: only its writer
   *  could tell how to read it. */
  reason: "not-in-schema" | "writer-not-known";
}

/** @beta */
export interface AgStoredForRead {
  value: AgMessage[];
  reports: AgStoredForReport[];
  /** The indexes of the records passed as `"not-known"`. */
  writerNotKnown: number[];
}

/** What a revision's message schema lacks. Empty: it reads everything this one defines. */
export interface RevisionRules {
  readonly roles?: readonly string[];
  readonly blocks?: readonly string[];
  /** Whether this message can only be read when its writer is known. */
  readonly needsWriter?: (message: AgMessage) => boolean;
}

/** An entry needs a proof first: the published readers of that revision read every message this function returns,
 *  without a report. It is easier to add one than to take one away. */
const REVISIONS: Readonly<Record<string, RevisionRules>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, RevisionRules>, Object.fromEntries(["1.0.0-draft.8", ...Array.from({ length: 11 }, (_, i) => `1.0.0-rc.${i + 1}`)].map((revision) => [revision, {}]))),
);

/**
 * The schema revisions {@link readStoredAgMessagesFor} can prepare messages for.
 *
 * @beta
 */
export const STORED_TARGET_REVISIONS: readonly string[] = Object.freeze(Object.keys(REVISIONS));

const PACKAGES = ["core", "claude-agent-sdk", "openai-agents", "google-adk", "vercel-ai", "pi"].map((name) => `@silverprotocol/${name}`);

/**
 * The packages and versions that count as a writer, both ends included. A `to`
 * that ends in `.x` means every later patch.
 *
 * @beta
 */
export const STORED_WRITERS: readonly { readonly name: string; readonly from: string; readonly to: string }[] = Object.freeze(
  PACKAGES.flatMap((name) => [
    ...(name.endsWith("/pi") ? [] : [{ name, from: "0.12.7", to: "0.12.x" }]),
    { name, from: name.endsWith("/pi") ? "1.0.0-rc.19" : "1.0.0-rc.1", to: PACKAGE.version },
  ]),
);

/** Major, minor, patch, and the number of a release candidate; a release comes after all of its candidates. */
function parse(version: string): number[] | undefined {
  const m = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9}|x)(?:-rc\.(\d{1,9}))?$/.exec(version);
  return m === null ? undefined : [m[1], m[2], m[3], m[4]].map((part) => (part === undefined || part === "x" ? Infinity : Number(part)));
}
function atMost(a: readonly number[], b: readonly number[]): boolean {
  const i = a.findIndex((part, at) => part !== b[at]);
  return i < 0 || a[i]! < b[i]!;
}

/**
 * Whether a stored message may name this writer. Check it before you store it.
 *
 * @beta
 */
export function isListedStoredWriter(writer: unknown): boolean {
  if (typeof writer !== "object" || writer === null) return false;
  const { name, version } = writer as { name?: unknown; version?: unknown };
  const asked = typeof version === "string" && !version.includes("x") ? parse(version) : undefined;
  if (asked === undefined) return false;
  return STORED_WRITERS.some((one) => one.name === name && atMost(parse(one.from)!, asked) && atMost(asked, parse(one.to)!));
}

const describe = (writer: unknown): string => {
  if (typeof writer !== "object" || writer === null) return writer === null ? "null" : typeof writer === "string" ? JSON.stringify(writer.slice(0, 80)) : typeof writer;
  const { name, version } = writer as { name?: unknown; version?: unknown };
  return [name, version].map((part) => (typeof part === "string" ? part.slice(0, 80) : typeof part)).join(" ");
};

/**
 * A stored message names no writer, or one that is not on {@link STORED_WRITERS}.
 *
 * @beta
 */
export class UnsupportedWriterError extends RangeError {
  override readonly name = "UnsupportedWriterError";
  constructor(
    /** Which message, counted from 0. */
    readonly index: number,
    /** What it named, in words and shortened. */
    readonly requested: string,
  ) {
    super(`Message ${index} has no listed writer (${requested}). Store PACKAGE beside each message. For one stored without it, pass the version that was running then, or "not-known".`);
  }
}

/**
 * Prepares stored messages for a client on an older schema: it leaves out what
 * that schema does not know and tells you what. Note the writer (package name
 * and version) beside each message, not once per chat: a message without one
 * is refused. For an old message you may name the version that your deployment
 * records show was running then, or pass `"not-known"` on purpose.
 *
 * **It does not turn a message into what an older package version would have
 * stored.** For that, run that older package version again over the framework's
 * own events, if you kept them. Today it changes nothing for any version on its
 * list, because their message schemas are the same, and no rule depends on the
 * writer. From the first such rule on, messages passed as `"not-known"` may be
 * left out; noting the writer for new messages now avoids that.
 *
 * `target` here accepts older revisions; on the normalizers it accepts only the
 * package's own so far. Keep the stored message: never store the result in its
 * place, and don't use it as a model's history. It does not remove secrets that
 * an older package version stored.
 *
 * Throws an `UnsupportedRevisionError` for a target that is missing or not on
 * {@link STORED_TARGET_REVISIONS}, and an {@link UnsupportedWriterError} for a
 * record without a listed writer. A value that is no message is reported.
 *
 * @beta
 */
export function readStoredAgMessagesFor(records: readonly AgStoredMessage[], options: { target: string }): AgStoredForRead {
  const asked: unknown = (options as { target?: unknown } | undefined)?.target;
  // Missing is never "the newest": the client would get a schema nobody asked for.
  if (checkTargetRevision(asked, STORED_TARGET_REVISIONS) === undefined) throw new UnsupportedRevisionError(undefined, STORED_TARGET_REVISIONS);
  return readFor(records, REVISIONS[asked as string]!);
}

/** {@link readStoredAgMessagesFor} for a revision's rules, so that a rule can be tested before there is one. */
export function readFor(records: readonly AgStoredMessage[], rules: RevisionRules): AgStoredForRead {
  const writerNotKnown: number[] = [];
  records.forEach((record: unknown, i) => {
    const writer = (record as { writer?: unknown } | null | undefined)?.writer;
    if (writer === "not-known") writerNotKnown.push(i);
    else if (!isListedStoredWriter(writer)) throw new UnsupportedWriterError(i, describe(writer));
  });
  const value: AgMessage[] = [];
  const reports: AgStoredForReport[] = [];
  records.forEach((record, i) => {
    const read = readStoredAgMessage(record.message);
    const found = read.reports.map((one): AgStoredForReport => ({ ...one, reason: "not-in-schema" }));
    const message = read.value;
    const whole = (reason: AgStoredForReport["reason"], ignoredType?: string): void => {
      // The whole stored value, also what was unreadable in it. It was read, so it is JSON.
      reports.push({ path: [i], ...(ignoredType !== undefined ? { ignoredType } : {}), raw: copyJson(record.message as JsonValue), reason });
    };
    if (message === undefined) for (const one of found) reports.push({ ...one, path: [i, ...one.path] });
    else if (rules.roles?.includes(message.role) === true) whole("not-in-schema", message.role);
    else if (record.writer === "not-known" && rules.needsWriter?.(message) === true) whole("writer-not-known");
    else {
      const kept = without(message.content as unknown as JsonValue[], rules.blocks ?? [], found.map((one) => one.path.slice(1)));
      const all = [...found, ...kept.reports.map((one) => ({ ...one, path: ["content", ...one.path] }))].sort((a, b) => inOrder(a.path, b.path));
      for (const one of all) reports.push({ ...one, path: [i, ...one.path] });
      value.push(kept.reports.length === 0 ? message : { ...message, content: kept.blocks as unknown as AgMessage["content"] });
    }
  });
  return { value, reports, writerNotKnown };
}

/** The order of the places in the stored value: the reports put it together again in that order. */
function inOrder(a: readonly (string | number)[], b: readonly (string | number)[]): number {
  const i = a.findIndex((part, at) => part !== b[at]);
  return i < 0 ? 0 : Number(a[i]) - Number(b[i]);
}

/** `blocks` without those of the types in `absent`, also inside a tool result. `lost`: the places in the stored
 *  list that are missing here already, so that a report names the stored place. */
function without(blocks: readonly JsonValue[], absent: readonly string[], lost: readonly (readonly (string | number)[])[]): { blocks: JsonValue[]; reports: AgStoredForReport[] } {
  const out: { blocks: JsonValue[]; reports: AgStoredForReport[] } = { blocks: [], reports: [] };
  if (absent.length === 0) return { blocks: [...blocks], reports: [] };
  let at = -1;
  for (const block of blocks) {
    do at++;
    while (lost.some((path) => path.length === 1 && path[0] === at));
    const { type, content } = block as { type: string; content?: JsonValue };
    if (absent.includes(type)) {
      out.reports.push({ path: [at], ignoredType: type, raw: block, reason: "not-in-schema" });
      continue;
    }
    if (type === "tool-result" && Array.isArray(content)) {
      const inner = without(content, absent, lost.filter((path) => path.length > 2 && path[0] === at).map((path) => path.slice(2)));
      out.blocks.push(inner.reports.length === 0 ? block : { ...(block as object), content: inner.blocks });
      for (const one of inner.reports) out.reports.push({ ...one, path: [at, "content", ...one.path] });
    } else out.blocks.push(block);
  }
  return out;
}
