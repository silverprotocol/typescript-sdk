import { JsonValue, toJsonValueSafeWithIssues } from "@silverprotocol/core";

/**
 * Parse a JSON string the vendor hands over (tool arguments, a tool's string
 * output) into a JsonValue nested no deeper than core's JSON_SAFE_MAX_DEPTH,
 * the bound every carried native value already has. A node at or below that
 * depth becomes core's max-depth mark, so the emitted event stays inside the depth a
 * consumer folds (AG_EVENT_MAX_DEPTH). `capped` says whether any node was cut.
 * Throws on a string that is not JSON, as `JSON.parse` does.
 */
export function parseVendorJson(raw: string): { value: JsonValue; capped: boolean } {
  const { value, issues } = toJsonValueSafeWithIssues(JSON.parse(raw));
  return { value: JsonValue.parse(value), capped: issues.some((i) => i.kind === "max-depth") };
}
