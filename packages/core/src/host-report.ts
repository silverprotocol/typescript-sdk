/**
 * host-report.ts: what a host tells a normalizer beside the framework's own
 * events. The names and the members are the same on every package; no client
 * sees such an event.
 */
import { z } from "zod";
import { AgInputToolResult, AgPausedAsk, JsonValue } from "./agjson.js";
import { HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_DENIED, HOST_STARTED, HOST_TOOL_RESULT } from "./host-names.js";
import { publicAsk } from "./public-ask.js";
import { type AgRecordReport, readBlocks } from "./record.js";

export * from "./host-names.js";

const HostReport = z.discriminatedUnion("type", [
  z.object({ type: z.literal(HOST_COMPLETE), result: JsonValue.optional() }),
  z.object({ type: z.literal(HOST_CANCELLED) }),
  // The tool that the question is about, for one whose call isn't in this run before it: an app's `grantModes` is asked with
  // it. No client sees it, and a wrong one costs nothing else. `ofMainAgent: true` is the app's word that the main agent asks,
  // and only by the framework's own word for that question; anything else says nothing.
  z.object({
    type: z.literal(HOST_ASK),
    ask: AgPausedAsk,
    toolName: z.string().optional().catch(undefined),
    serverName: z.string().optional().catch(undefined),
    ofMainAgent: z.literal(true).optional().catch(undefined),
  }),
  z.object({ type: z.literal(HOST_ASK_END), askId: z.string() }),
  z.object({ type: z.literal(HOST_TOOL_RESULT), result: AgInputToolResult }),
  z.object({ type: z.literal(HOST_DENIED), toolCallId: z.string() }),
  z.object({ type: z.literal(HOST_STARTED), toolCallId: z.string() }),
]);
/**
 * A report by its `type`, without members that nobody defined. `omitted`: what was left out of a result's `content`, since
 * this version can't read it. The rest of the result counts. Each `raw` there is what came, unread
 * and with whatever key it holds: tell a client the kind, and never pass `raw` on.
 *
 * @beta
 */
export type AgHostReport = z.infer<typeof HostReport> & { omitted?: readonly AgRecordReport[] };
const TYPES: ReadonlySet<unknown> = new Set(HostReport.options.map((one) => one.shape.type.value));

/**
 * The report in a pushed native. `undefined`: it is none, or a
 * {@link HOST_ERROR}, which each package reads by itself. `"malformed"`: it has
 * the type of one and not its members; say so with an `error` event, for a
 * {@link HOST_ASK_END} with a sign alone, and never read it as the framework's own. A reported question comes back as {@link publicAsk} gives it.
 *
 * @beta
 */
export function readHostReport(native: JsonValue): AgHostReport | "malformed" | undefined {
  if (typeof native !== "object" || native === null || Array.isArray(native) || !TYPES.has(native["type"])) return undefined;
  const { result } = native;
  // A newer client can send a kind of block that nobody here knows. The call has its result all the same.
  const content = native["type"] === HOST_TOOL_RESULT && typeof result === "object" && result !== null && !Array.isArray(result) ? result["content"] : undefined;
  const { value, reports } = Array.isArray(content) ? readBlocks(content, ["result", "content"]) : { value: undefined, reports: [] };
  const read = HostReport.safeParse(value === undefined ? native : { ...native, result: { ...(result as { [k: string]: JsonValue }), content: value } });
  if (read.success && read.data.type === HOST_ASK) return { ...read.data, ask: publicAsk(read.data.ask) };
  return read.success ? { ...read.data, ...(reports.length > 0 ? { omitted: reports } : {}) } : "malformed";
}
