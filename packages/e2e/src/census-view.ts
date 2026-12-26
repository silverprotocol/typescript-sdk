/** The recording as the census reads it: two frameworks' own views (pi-record.ts, openai-record.ts), else as it is. */
import type { JsonValue } from "@silverprotocol/core";
import type { Framework } from "./census.js";
import { openaiCensusEvents } from "./openai-record.js";
import { piCensusEvents } from "./pi-record.js";

export function censusView(framework: Framework, native: JsonValue): JsonValue {
  if (!Array.isArray(native)) return native;
  return framework === "pi" ? piCensusEvents(native) : framework === "openai" ? openaiCensusEvents(native) : native;
}
