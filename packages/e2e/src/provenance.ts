/**
 * provenance.ts — the cassette provenance sidecar contract.
 *
 * Every `corpus/<scn>/<fw>.native.json` ships a sibling
 * `corpus/<scn>/<fw>.provenance.json` recording WHERE the cassette's bytes
 * came from — a real captured provider run, or a hand-authored fixture — so
 * an outsider can distinguish real-provider evidence from fixtures without
 * spelunking git history or prose task reports (the audit's "outsider cannot
 * distinguish real-provider evidence from hand-authored fixtures" blast).
 *
 * Shape (locked):
 *   { kind: "capture"|"capture-invented"|"fixture"|"authored", capturedAt: string|null,
 *     sdkVersion: string|null, model: string|null, note?: string }
 *
 * Unknown metadata is `null`, never invented: each committed sidecar's fields
 * were sourced from native-cassette field extraction, git history and earlier
 * task write-ups, NOT guesswork.
 */

export type ProvenanceKind = "capture" | "capture-invented" | "fixture" | "authored";

export interface ProvenanceSidecar {
  kind: ProvenanceKind;
  capturedAt: string | null;
  sdkVersion: string | null;
  model: string | null;
  note?: string;
}

// "capture-invented" — a live run gave the shape, the order, the ids and the counts; what a third party wrote in it, and the
// answer that rests on it, is invented. The `note` says what is which. It shows how a stream looks, and is no evidence of what
// a provider or a page said.
//
// "authored" — FIXTURES.md Layer B (workspace#10): an authored-from-real-shapes
// transcript whose provenance is a per-frame sourceMap instead of a capture
// date/model; admitted only under the Layer-B conditions and gated by
// transcript-contract.test.ts, never by the replay machinery.
const PROVENANCE_KINDS: readonly string[] = ["capture", "capture-invented", "fixture", "authored"] satisfies ProvenanceKind[];

/** Type-predicate guard — narrows a parsed JSON value to the literal
 *  `ProvenanceKind` union by membership (mirrors replay.ts's isFramework /
 *  isReviewedShape pattern — no cast on the value). */
export function isProvenanceKind(v: unknown): v is ProvenanceKind {
  return typeof v === "string" && PROVENANCE_KINDS.includes(v);
}
