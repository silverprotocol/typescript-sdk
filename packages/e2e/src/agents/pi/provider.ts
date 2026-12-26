/** Which provider a Pi capture runs on. Imports nothing of Pi, so the capture CLI can ask without Pi installed. */
const KEY_ENV_VARS = { anthropic: "ANTHROPIC_API_KEY", google: "GOOGLE_API_KEY", openai: "OPENAI_API_KEY" } as const;
export type PiProvider = keyof typeof KEY_ENV_VARS;

/** The provider a model id belongs to. */
export function piProviderOf(model: string): PiProvider {
  return model.startsWith("claude-") ? "anthropic" : model.startsWith("gemini-") ? "google" : "openai";
}

/** The environment variable that holds the key for a model id. */
export const piKeyEnvVar = (model: string): string => KEY_ENV_VARS[piProviderOf(model)];
