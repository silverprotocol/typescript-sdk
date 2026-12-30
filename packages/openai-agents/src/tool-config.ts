/** What this package leaves out of a tool's or a server's settings, and of any object that it passes on. */
import { JsonValue } from "@silverprotocol/core";

const isJsonObject = (v: unknown): v is { readonly [k: string]: JsonValue } => typeof v === "object" && v !== null && !Array.isArray(v);

/** A `{tool_names, read_only}` filter, by its two known members. */
function mcpToolFilter(v: JsonValue | undefined): JsonValue | undefined {
  if (!isJsonObject(v)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  if (isStringArray(v.tool_names)) out.tool_names = v.tool_names;
  if (typeof v.read_only === "boolean") out.read_only = v.read_only;
  return out;
}

function isStringArray(v: JsonValue | undefined): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === "string");
}

/**
 * The members of a hosted MCP tool entry (`type: "mcp"`) this facet carries.
 * The entry is the host's own tool configuration, so it also holds connection
 * settings; those are not part of the listing. A member absent from this table,
 * one a later SDK adds included, is not carried, and neither is a listed member
 * whose value does not have the shape its reader checks.
 */
const MCP_ENTRY_MEMBERS: ReadonlyMap<string, (v: JsonValue) => JsonValue | undefined> = new Map([
  ["type", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["server_label", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["server_description", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["connector_id", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["allowed_tools", (v: JsonValue) => (isStringArray(v) ? v : mcpToolFilter(v))],
  ["allowed_callers", (v: JsonValue) => (isStringArray(v) ? v : undefined)],
  [
    "require_approval",
    (v: JsonValue) => {
      if (typeof v === "string") return v;
      if (!isJsonObject(v)) return undefined;
      const always = mcpToolFilter(v.always);
      const never = mcpToolFilter(v.never);
      return { ...(always !== undefined ? { always } : {}), ...(never !== undefined ? { never } : {}) };
    },
  ],
  ["defer_loading", (v: JsonValue) => (typeof v === "boolean" ? v : undefined)],
]);

/** The connection settings of a hosted MCP server, in the wire and the SDK
 *  option spellings, as they appear beside a server label on an object that is
 *  not itself an `mcp` entry (whose other members are carried). */
const MCP_CONNECTION_MEMBERS: ReadonlySet<string> = new Set([
  "server_url",
  "serverUrl",
  "authorization",
  "headers",
  "tunnel_id",
  "tunnelId",
]);

/** Members that hold a credential wherever they stand, by their name without case, `-` and `_`:
 *  the names that core's `publicNative` has. */
const CREDENTIAL_MEMBERS: ReadonlySet<string> = new Set([
  "authorization", "proxyauthorization", "apikey", "xapikey", "xgoogapikey", "accesstoken", "refreshtoken", "idtoken", "authtoken", "xauthtoken", "bearertoken",
  "sessiontoken", "xamzsecuritytoken", "clientsecret", "secretkey", "secretaccesskey", "awssecretaccesskey", "privatekey", "password", "passwd", "passphrase", "cookie", "setcookie",
]);

/** A text, or a list of texts, under such a name. A property of a schema with that name is an object, and stays. */
function isCredentialMember(name: string, v: JsonValue): boolean {
  return (typeof v === "string" || (isStringArray(v) && v.length > 0)) && CREDENTIAL_MEMBERS.has(name.toLowerCase().replace(/[-_]/g, ""));
}

/**
 * A copy of `value` in which every hosted MCP tool entry, at any depth, is
 * reduced to {@link MCP_ENTRY_MEMBERS}. An object of another type that names a
 * server label loses {@link MCP_CONNECTION_MEMBERS}, a container network
 * policy its `domain_secrets` (`domainSecrets`), and any object the
 * {@link CREDENTIAL_MEMBERS}. Everything else is carried as `JsonValue.parse`
 * gives it. A function tool's `parameters` are a schema, whose properties map
 * names to objects, so a parameter called `headers` or `server_url` is kept.
 * The match is by shape alone: a schema `default` or `examples` value that is
 * itself an object of type `mcp` is reduced too, and so is a Responses
 * `tool_choice` of that type, which loses its `name`.
 */
export function carriedToolConfig(value: unknown): JsonValue {
  return reduceToolConfig(JsonValue.parse(value));
}

export function reduceToolConfig(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reduceToolConfig);
  if (!isJsonObject(value)) return value;
  const out: { [k: string]: JsonValue } = {};
  if (value.type === "mcp") {
    for (const [k, v] of Object.entries(value)) {
      const kept = MCP_ENTRY_MEMBERS.get(k)?.(v);
      if (kept !== undefined) out[k] = kept;
    }
    return out;
  }
  const labelled = typeof value.server_label === "string" || typeof value.serverLabel === "string";
  for (const [k, v] of Object.entries(value)) {
    // Assigning this key would set the copy's prototype (§13.7).
    if (k === "__proto__") continue;
    if (labelled && MCP_CONNECTION_MEMBERS.has(k)) continue;
    if ((k === "domain_secrets" || k === "domainSecrets") && Array.isArray(v)) continue;
    if (isCredentialMember(k, v)) continue;
    out[k] = reduceToolConfig(v);
  }
  return out;
}
