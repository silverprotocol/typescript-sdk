/**
 * Served-model preflight for the runAsync and workflow capture agents.
 *
 * WHY: Google retires a Gemini model by routing its name to a newer one on the
 * server. On 2026-10-27 a `generateContent` for `gemini-3.7-flash` answered
 * with `modelVersion: "gemini-3.8-flash"`, and one for `gemini-3.5-flash` with
 * `"gemini-3.6-flash"` (the changelog deprecated 3.7-flash on 2026-10-08). A
 * capture cannot see this on its own: capture-cli writes the REQUESTED model
 * into the provenance file, `@google/adk` 2.3.0's `LlmResponse` has no
 * `modelVersion` (runAsync events never carry it), and the Live path stamps
 * the requested name (`dist/esm/models/google_llm.js` :215). A refresh of a
 * routed seed would record the newer model's output under the old label while
 * replay stays green.
 *
 * WHAT: before the run, one `generateContent` for the requested model through
 * `@google/genai`, and a throw unless the response's `modelVersion` names that
 * model. It costs one short call per capture and writes nothing to the
 * cassette.
 *
 * NOT LIVE: a Live-only model answers `generateContent` with a 400 ("only
 * supports real-time bidirectional streaming", gemini-3.8-live, 2026-10-27), so
 * `live.ts` has no preflight; its Live session reports no served model either.
 */
import { GoogleGenAI } from "@google/genai";

/** The model id as the service names it in `modelVersion`: no `models/` prefix. */
function bareModelId(model: string): string {
  return model.startsWith("models/") ? model.slice("models/".length) : model;
}

/**
 * Whether `served` (a response's `modelVersion`) is the `requested` model: the
 * same id, or the same id with a numeric revision suffix (`gemini-x-001`). Any
 * other id, a longer name included (`gemini-x-lite` for `gemini-x`), is not.
 */
/** The model the capture agents ask for when the input names none: the capture
 *  CLI's adk default (`DEFAULT_MODEL.adk`, capture-cli.ts), which a test keeps
 *  in step. The CLI always passes a model, so only a direct caller reaches it. */
export const ADK_CAPTURE_FALLBACK_MODEL = "gemini-3.8-flash";

export function isServedModel(requested: string, served: string): boolean {
  const want = bareModelId(requested);
  if (served === want) return true;
  return served.startsWith(`${want}-`) && /^\d+$/.test(served.slice(want.length + 1));
}

/** One `generateContent` for `model`; resolves with the response's `modelVersion`. */
export type ServedModelProbe = (model: string) => Promise<{ modelVersion?: string | undefined }>;

/** The default probe: one short `generateContent` through `@google/genai`. */
export function genaiServedModelProbe(apiKey: string): ServedModelProbe {
  const ai = new GoogleGenAI({ apiKey });
  return (model) =>
    ai.models.generateContent({ model, contents: "Reply with the word ok.", config: { maxOutputTokens: 64 } });
}

/**
 * Throws unless the service serves `model` under its own name. The error names
 * both models, so the operator sees the routing instead of a mislabeled
 * cassette. A response without `modelVersion` also throws: the check cannot
 * pass without the service's word.
 */
export async function assertServedModel(model: string, probe: ServedModelProbe): Promise<void> {
  const { modelVersion } = await probe(model);
  if (typeof modelVersion !== "string" || modelVersion.length === 0) {
    throw new Error(`served-model preflight: the response for ${model} carries no modelVersion, so the served model is unknown`);
  }
  if (!isServedModel(model, modelVersion)) {
    throw new Error(
      `served-model preflight: requested ${model} but the service answered as ${modelVersion}; ` +
        `the name is routed, so a capture would record ${modelVersion} output under the ${model} label`,
    );
  }
}
