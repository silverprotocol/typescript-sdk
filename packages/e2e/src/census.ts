/**
 * census.ts — value-census lossiness engine for the AgJSON E2E conformance harness.
 *
 * Compares a captured NATIVE event stream (JsonValue) against the normalized
 * AgJSON output and reports which native scalar values had no home in the AgJSON
 * ("drops"), plus which norm-paths are new relative to a known registry.
 *
 * Coverage rule (four steps, evaluated in order for each leaf):
 *   1. transforms.get(leaf.norm) → target norm-path (or an any-of list of
 *      targets, at least one of which must be present) → MAPPED, value-verified:
 *      a non-null source MUST have a leaf at the target norm-path somewhere in
 *      the agjson (any value — this is a structural "did it land at all" check,
 *      not a value-equality check, so legitimate renames like stop_reason→
 *      finishReason and legitimately-ambient targets like isError:false are
 *      NOT false positives). A non-null source whose target is absent ⇒ DROP.
 *      A null source is trivially mapped (nothing to assert).
 *   2. allowlist.get(leaf.norm) → {reviewed, frameworks} → shape-scoped:
 *        - reviewed:"any"        → ignorable regardless of value.
 *        - reviewed:"null-only"  → ignorable ONLY while the value is null; a
 *          populated (non-null) value falls through to Rule 3/4 like any
 *          unregistered leaf (closes the hole where a null-reviewed
 *          drop silently masked a later population of that same path).
 *      An entry whose `frameworks` excludes the current `framework` does not
 *      apply at all (closes the framework-unscoped-guard hole).
 *   3. value is AMBIENT (0, '', false, true, null) → always a drop (never
 *      auto-covered by value-match — coincidental collisions would mask real loss)
 *   4. else (distinctive value): covered iff leaf.value ∈ collectValues(agjson), or it is
 *      the whole text of a block whose text.delta or reasoning.delta events, joined, give it
 *
 * An empty string under a key named `text` holds nothing that could be lost, so it is no drop.
 *
 * CAVEAT (spec §4.5): drops===[] is NOT proof of zero real loss for ambient-valued
 * fields unless those fields are explicitly registered in transforms/allowlist.
 * The census is a review-aid and growth-guard, not an exhaustive proof — and Rule 1's
 * presence check does not prove the target carries the SAME value, only that the
 * mapped field landed somewhere (a wrong-but-present value is not caught).
 */

import type { JsonValue } from "@silverprotocol/core";

// ─── Public types ─────────────────────────────────────────────────────────────

export type Scalar = string | number | boolean | null;

export interface Leaf {
  /** Fully-qualified path with concrete indices, e.g. `[2].content[0].text` */
  path: string;
  /** Path with all `[n]` → `[*]`, e.g. `[*].content[*].text` */
  norm: string;
  value: Scalar;
}

/** The set of supported facet normalizer identifiers (guard-scoping domain —
 *  replay.ts infers this from the cassette filename and threads it through). */
export type Framework = "claude" | "openai" | "adk" | "vercel" | "pi";

/**
 * How a `known-acceptable-drops.json` entry's shape was reviewed:
 *   - "null-only": ignorable ONLY while the source value is null. A populated
 *     value is NOT covered by this entry — it is re-scrutinized like any
 *     unregistered leaf.
 *   - "any": ignorable regardless of value — a genuinely homeless field; no
 *     future population would ever gain an AgJSON home.
 */
export type ReviewedShape = "null-only" | "any";

/** One allowlist entry's review scoping (paired with its norm-path key). */
export interface AllowlistReview {
  reviewed: ReviewedShape;
  /** Frameworks this entry's shape was reviewed against. Omitted = applies
   *  regardless of framework (a framework-agnostic entry, or the caller did
   *  not supply a `framework` context). */
  frameworks?: Framework[];
}

export interface CensusInput {
  /** The captured native event stream — an array of raw provider events (JsonValue). */
  native: JsonValue;
  /** The AgJSON output produced by the normalizer. */
  agjson: JsonValue;
  /** source norm-path → target norm-path, or an ANY-OF list of targets. A
   *  registered source whose value is non-null asserts a leaf exists at the
   *  target (at least one listed target) norm-path in the agjson. A list is
   *  for a value whose home depends on the close: e.g. a claude result's
   *  stop_reason lands on finishReason when the turn closes turn.done, and
   *  on the result-meta carry when it closes turn.error. */
  transforms: Map<string, string | readonly string[]>;
  /** norm-path → review scoping (reviewed shape + optional framework scope). */
  allowlist: Map<string, AllowlistReview>;
  /** Every classified norm-path (union of transforms, allowlist, and any prior manual triage). */
  registry: Set<string>;
  /** The framework of the cassette being censused. Used to filter allowlist
   *  entries scoped to a different framework (Rule 2). Omitted = no framework
   *  filtering (every allowlist entry applies regardless of scope). */
  framework?: Framework;
}

export interface CensusReport {
  /** Native leaves with no home in the AgJSON (unclassified drops). */
  drops: Leaf[];
  /** norm-paths not in the registry (each appears at most once). */
  newFields: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// dynamic-key wildcard ({*})
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Allowlist/registry paths may contain `{*}` as a KEY segment wildcard,
 * matching exactly one dot-delimited object key (never crossing a `.`).
 *
 * Rationale (first vercel triage, 2026-07-25): some native wire keys are
 * per-run generated ids — e.g. ai@7's finish-step telemetry
 * `performance.toolExecutionMs.<toolCallId>` — so a literal-key entry goes
 * stale on EVERY re-capture, minting a fresh untriaged path each time
 * (allowlist + registry churn with zero information). `{*}` entries classify
 * the POSITION once. Note the asymmetry with `[*]`: array indices are
 * normalized to `[*]` by normalizePath at flatten time, but object keys are
 * preserved verbatim (they are usually semantic — tool names, header names);
 * `{*}` is the OPT-IN escape hatch for the generated-key exception, matched
 * at LOOKUP time. Exact entries always win over wildcard entries.
 */
export function compileWildcardPath(pattern: string): (norm: string) => boolean {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped.replaceAll("\\{\\*\\}", "[^.]+")}$`);
  return (norm) => re.test(norm);
}

// ─────────────────────────────────────────────────────────────────────────────
// normalizePath
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Containers whose OBJECT KEYS are opaque, per-capture provider ids rather than
 * stable field names. Their keys are volatile in exactly the way array indices
 * are, so the key immediately under them is collapsed to `{id}` for the same
 * reason `[n]` becomes `[*]`: otherwise every capture mints a brand-new
 * norm-path and the `newFields` gate can never be satisfied.
 *
 * This list is deliberately EXPLICIT rather than a heuristic on key shape. A
 * pattern like /^[a-z]+_[A-Za-z0-9]{20,}$/ would also swallow keys that carry
 * real meaning and must stay distinct — `modelUsage.claude-sonnet-5`,
 * `modelUsage.claude-fable-5-1` and friends are registered per model ON PURPOSE
 * (a new serving model is a finding, not noise). Add an entry here only when the
 * key is provably an opaque id minted per run.
 *
 * - `wire_tool_inputs` (claude-agent-sdk 0.3.272, undeclared in sdk.d.ts): the
 *   verbatim wire copy of each tool call's input, keyed by `tool_use_id`.
 * - `requestedToolConfirmations` (ADK event actions): what ADK asks a person, keyed by the id of the call.
 */
const ID_KEYED_CONTAINERS = ["wire_tool_inputs", "requestedToolConfirmations"] as const;

/**
 * Containers keyed by an opaque name whose VALUE is a scalar, so everything after
 * the container to the end of the path is the key, dots included. Such a key
 * collapses to `{id}` whole.
 *
 * - `artifactDelta` (ADK event actions, carried on a provider-raw block's `raw`):
 *   filename → saved version (@google/adk 2.1.0 types it `{ [key: string]:
 *   number }`; census.test.ts pins that). A filename can contain dots
 *   (`report.txt`), and the first save is version 0, an ambient value that Rule 3
 *   would call a drop. The collapse gives the native and the AgJSON path one
 *   shared norm-path, so a transform can check that the carry landed.
 *
 * Each entry names the container WITH its parent (`actions.artifactDelta`,
 * `raw.artifactDelta`), so a same-named key elsewhere (a state key called
 * `artifactDelta`) keeps its own leaves.
 */
const LEAF_KEYED_CONTAINERS = ["actions.artifactDelta", "raw.artifactDelta"] as const;

/**
 * Collapses every concrete numeric index `[n]` to `[*]`, and the opaque id key
 * directly under each {@link ID_KEYED_CONTAINERS} entry to `{id}`, so that
 * structurally equivalent paths across different array positions and different
 * captures compare equal.
 */
export function normalizePath(path: string): string {
  let out = path.replace(/\[\d+\]/g, "[*]");
  for (const container of ID_KEYED_CONTAINERS) {
    // Only the ONE segment directly under the container is an id; anything
    // deeper is a real field name and must survive.
    out = out.replace(new RegExp(`(\\.${container}\\.)[^.\\[]+`, "g"), "$1{id}");
  }
  for (const container of LEAF_KEYED_CONTAINERS) {
    // The key runs to the end of the path (the value is a scalar), so a dotted
    // key collapses whole; a path that goes on into an array is left alone.
    out = out.replace(new RegExp(`(\\.${container.replaceAll(".", "\\.")}\\.)[^\\[]+$`), "$1{id}");
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// flattenLeaves
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Recursively walks `value` and returns every primitive (Scalar) leaf with its
 * fully-qualified `path` and the normalized `norm`.
 *
 * Path conventions:
 *   - Object key: append `.key`  (or just `key` at root)
 *   - Array element: append `[i]`
 *
 * @param value  The JSON value to walk.
 * @param path   Optional prefix for the current position (default: "").
 */
export function flattenLeaves(value: JsonValue, path = ""): Leaf[] {
  if (value === null || typeof value !== "object") {
    // Scalar leaf
    const scalar = value as Scalar;
    return [{ path, norm: normalizePath(path), value: scalar }];
  }

  if (Array.isArray(value)) {
    const result: Leaf[] = [];
    for (let i = 0; i < value.length; i++) {
      const childPath = `${path}[${i}]`;
      const item = value[i];
      if (item !== undefined) {
        result.push(...flattenLeaves(item, childPath));
      }
    }
    return result;
  }

  // Plain object
  const result: Leaf[] = [];
  for (const key of Object.keys(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    const child = (value as Record<string, JsonValue>)[key];
    if (child !== undefined) {
      result.push(...flattenLeaves(child, childPath));
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// collectValues
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Recursively walks the AgJSON output and returns a Set of every Scalar present,
 * including values nested inside opaque JsonValue blobs (structuredContent,
 * provider-raw `raw`, etc.).
 */
export function collectValues(agjson: JsonValue): Set<Scalar> {
  const result = new Set<Scalar>();

  function walk(v: JsonValue): void {
    if (v === null || typeof v !== "object") {
      result.add(v as Scalar);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined) walk(item);
      }
      return;
    }
    for (const key of Object.keys(v)) {
      const child = (v as Record<string, JsonValue>)[key];
      if (child !== undefined) walk(child);
    }
  }

  walk(agjson);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Ambient scalar guard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when the value is an "ambient" scalar — one that is so common
 * across unrelated fields that a coincidental presence in the AgJSON value-set
 * cannot be trusted as coverage evidence.
 *
 * Ambient scalars: 0, '' (empty string), false, true, null.
 */
function isAmbient(v: Scalar): boolean {
  return v === 0 || v === "" || v === false || v === true || v === null;
}

/**
 * Each block's whole text: its text.delta or reasoning.delta events, joined in order. A
 * text found here has reached the client in pieces. It does not say that a stored block
 * equals it; the fold tests check that.
 */
function joinedText(agjson: JsonValue): string[] {
  const blocks = new Map<string, string>();
  for (const e of Array.isArray(agjson) ? agjson : []) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) continue;
    const { type, id, messageId, delta } = e;
    if ((type !== "text.delta" && type !== "reasoning.delta") || typeof delta !== "string") continue;
    const key = JSON.stringify([type, messageId ?? null, id ?? null]);
    blocks.set(key, (blocks.get(key) ?? "") + delta);
  }
  return [...blocks.values()];
}

// ─────────────────────────────────────────────────────────────────────────────
// census
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Produces a CensusReport for one normalizer run.
 *
 * Classification order for each native leaf:
 *   1. transforms  → mapped, value-verified (drop iff non-null source AND the
 *      target norm-path has NO leaf anywhere in the agjson — presence, not
 *      value-equality; see the module header)
 *   2. allowlist   → shape-scoped ignorable (reviewed:"any" always applies;
 *      reviewed:"null-only" applies only while value===null; an entry scoped
 *      to `frameworks` that excludes the current `framework` does not apply)
 *   3. ambient     → drop     (never auto-covered)
 *   4. distinctive → covered iff value ∈ collectValues(agjson); else drop
 *
 * newFields = leaf.norm values not in registry (deduplicated).
 */
export function census(input: CensusInput): CensusReport {
  const { native, agjson, transforms, allowlist, registry, framework } = input;

  const leaves = flattenLeaves(native);
  const agJsonValues = collectValues(agjson);
  for (const text of joinedText(agjson)) agJsonValues.add(text);
  const agJsonNormPaths = new Set(flattenLeaves(agjson).map((l) => l.norm));

  // Precompile {*} dynamic-key wildcard entries (see compileWildcardPath).
  const wildcardAllow: Array<[(norm: string) => boolean, AllowlistReview]> = [];
  for (const [path, review] of allowlist) {
    if (path.includes("{*}")) wildcardAllow.push([compileWildcardPath(path), review]);
  }
  const wildcardRegistry: Array<(norm: string) => boolean> = [];
  for (const path of registry) {
    if (path.includes("{*}")) wildcardRegistry.push(compileWildcardPath(path));
  }

  const drops: Leaf[] = [];
  const seenNewFields = new Set<string>();
  const newFields: string[] = [];

  for (const leaf of leaves) {
    // Track new norm-paths (before classification, so even mapped/allowlisted
    // paths that are new to the registry are surfaced for triage).
    if (
      !registry.has(leaf.norm) &&
      !wildcardRegistry.some((m) => m(leaf.norm)) &&
      !seenNewFields.has(leaf.norm)
    ) {
      seenNewFields.add(leaf.norm);
      newFields.push(leaf.norm);
    }

    // ── Rule 1: transforms (mapped, value-verifying) ────────────────────────
    const target = transforms.get(leaf.norm);
    if (target !== undefined) {
      const targets = typeof target === "string" ? [target] : target;
      if (leaf.value !== null && !targets.some((t) => agJsonNormPaths.has(t))) {
        // The mapped target never landed anywhere in the agjson — a genuine
        // drop (a transforms-registered value that vanishes).
        drops.push(leaf);
      }
      continue; // registered — Rule 1 owns this leaf either way
    }

    // ── Rule 2: allowlist (shape-scoped) ─────────────────────────────────────
    // Exact entry wins; a {*} dynamic-key wildcard entry is the fallback.
    const review =
      allowlist.get(leaf.norm) ?? wildcardAllow.find(([m]) => m(leaf.norm))?.[1];
    if (review !== undefined) {
      const outOfScope =
        review.frameworks !== undefined &&
        framework !== undefined &&
        !review.frameworks.includes(framework);
      if (!outOfScope && (review.reviewed === "any" || leaf.value === null)) {
        continue; // ignorable
      }
      // reviewed:"null-only" with a populated value (or out-of-scope framework)
      // falls through to Rule 3/4 below.
    }

    // An empty text holds nothing (a stream's last event can have one).
    if (leaf.value === "" && /(?:^|\.)text$/.test(leaf.norm)) continue;

    // ── Rule 3: ambient scalar ────────────────────────────────────────────────
    if (isAmbient(leaf.value)) {
      drops.push(leaf); // always a drop — never auto-covered
      continue;
    }

    // ── Rule 4: distinctive value — check verbatim presence in AgJSON ────────
    if (!agJsonValues.has(leaf.value)) {
      drops.push(leaf);
    }
  }

  return { drops, newFields };
}
