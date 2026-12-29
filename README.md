# @silverprotocol/typescript-sdk

[![core](https://img.shields.io/npm/v/%40silverprotocol%2Fcore?label=core&color=0a7)](https://www.npmjs.com/package/@silverprotocol/core)
[![claude-agent-sdk](https://img.shields.io/npm/v/%40silverprotocol%2Fclaude-agent-sdk?label=claude-agent-sdk&color=0a7)](https://www.npmjs.com/package/@silverprotocol/claude-agent-sdk)
[![openai-agents](https://img.shields.io/npm/v/%40silverprotocol%2Fopenai-agents?label=openai-agents&color=0a7)](https://www.npmjs.com/package/@silverprotocol/openai-agents)
[![google-adk](https://img.shields.io/npm/v/%40silverprotocol%2Fgoogle-adk?label=google-adk&color=0a7)](https://www.npmjs.com/package/@silverprotocol/google-adk)
[![vercel-ai](https://img.shields.io/npm/v/%40silverprotocol%2Fvercel-ai?label=vercel-ai&color=0a7)](https://www.npmjs.com/package/@silverprotocol/vercel-ai)
[![richtext](https://img.shields.io/npm/v/%40silverprotocol%2Frichtext?label=richtext&color=0a7)](https://www.npmjs.com/package/@silverprotocol/richtext)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

The TypeScript SDK for **AgJSON** — the open, typed transport for normalized
agent-framework I/O, unopinionated about storage and rendering. Open source (MIT).

## Install

```bash
npm install @silverprotocol/core @silverprotocol/claude-agent-sdk
# or openai-agents / google-adk for other frameworks
```

Requires Node.js 22.12 or later. The packages are ES modules: `import` them,
or `require()` them from CommonJS, which Node supports for ES modules from
22.12 on.

## Packages

- **`@silverprotocol/core`** — the AgJSON types (`AgInput`, `AgEvent`,
  `AgMessage`, `AgReduceResult`), the stateful-per-invoke `Normalizer` interface
  (`push(native): AgEvent[]` / `flush(): AgEvent[]`), and the normative `Reducer`
  and `reduce()` (stream → object graph).
- **`@silverprotocol/<framework>`** — per-framework normalizers
  (`claude-agent-sdk`, `openai-agents`, `google-adk`, …) that translate each
  framework's native events ⇄ AgJSON. **Producers** ship a `createXNormalizer()`
  function; **consumers** use `ingestAgEvent()` to validate and load AgJSON
  from the wire, as it returns a copy that core builds; `AgEvent.parse()` checks
  a value against the schema only. Bound the size of untrusted input before it
  reaches the SDK. Then validate it with core's entry points (`ingestAgEvent`,
  `ingestAgEvents`, `checkAgInput`, `readStoredAgMessage`,
  `readStoredAgMessages` and `readStoredAgMemoryRecords`) rather than a direct
  `parse` or `safeParse` on an exported schema. The entry points stop
  validating a list or map at its first invalid entry, where a direct parse is
  not guaranteed to. `ingestAgEvents` still checks each event it is given, and
  the stored-record readers still check and report each entry they omit, so
  bound the size first.
- **`@silverprotocol/richtext`** — the headless rich-text block model for
  AgJSON `text` content: a typed markdown-subset AST (`parseRichText`) plus the
  one shared safety policy (HTML always literal, link `href` scheme-allowlisted),
  streaming-tolerant by design. No components, no styling, no dependencies —
  hosts map the AST onto their own renderers.
- **`AGJSON_VERSION`** — the wire schema version (`1.0.0-rc.10`).

The **Normalizer contract**: stateful-per-invoke, lifetime-scoped normalizer
that batches native events into normalized `AgEvent[]` via `push()`, then
finalizes with `flush()` to seal pending turns and close the output stream.
An event any of the five normalizers returns shares no object with a native you
pushed, so mutating a native after `push()` never changes an event already
returned.

The **AgJSON spec** ships with the SilverProtocol workspace and publishes with
every release (current wire version `1.0.0-rc.10`). This repository is
subtree-vendored from the private SilverProtocol workspace — issues and PRs
are welcome here.

## Files on your server

An agent can make a file on your server: a report, a chart, a spreadsheet. Your
users can't open a path on your server. AgJSON can carry a file's bytes in an event,
but then everyone who can read the conversation has them, and every event store does.
**We recommend a small tool of your own that stores the file and returns a link.**
This is advice, not a rule of AgJSON.

1. **The tool,** for example `share_file`, takes a path, copies that file to your
   storage and returns a link to a route of your app, such as
   `https://app.example/files/<id>`.
2. **The route** checks on every request whether this user may see the conversation.
   Then it redirects to a storage link that expires after a minute.
3. **Your client** shows the link from the tool's result.

Don't let the tool return the storage link itself. It would be in the events and in
the stored conversation: broken once it expires, and until then open to everyone who
can read them.

**The rules that keep it safe:**

- **A folder with nothing but files for the user.** Give the tool a folder of its own
  for each run. Never the agent's home, its settings or its working folder: your user
  only has to ask, and gets every file in it. Refuse names that start with a dot, too.
- **Only files from that folder, checked on the opened file.** The model chooses the
  path. Resolve links and `..` and refuse what is outside. That alone is not enough,
  because the folder can change before you open the file. So open it without following
  a link, make sure it is one regular file with only one name, and check where the
  opened file is, before and after you read it.
- **Put the folder on a file system that holds nothing else,** for example a separate
  volume. A file can have a second name in another folder (a hard link), but never on
  another file system: that is a rule of the operating system. So no such name leads out
  of the folder, or from outside into it.
- **The model gives only the path.** The folder and the conversation come from your app.
- **Limit the types, the size and the number.** Leave out HTML and SVG, because a
  browser runs scripts in them. Every call stores a copy.
- **Send every file as a download.** Check that your storage really answers with
  `content-disposition: attachment`, the stored type and
  `x-content-type-options: nosniff`, from another origin than your app.
- **In your client, open only your own links.** A model writes text, and text can hold
  any link. Parse the link and compare its origin and its path. Comparing the beginning
  is not enough: a browser reads `/files/../account/delete` as `/account/delete`.
- **Delete a conversation's files with the conversation.** The example doesn't do this.
- **An agent that can run commands can copy any file it can read into its folder.**
  Then only a sandbox protects your other files.

What a client gets from such a tool on each framework:

| Package | What the tool should return | What `tool.done` holds |
| --- | --- | --- |
| `google-adk` | MCP's form: a text and a `resource_link` | the text and a `resource-link` block |
| `claude-agent-sdk` | an MCP `resource_link` | the link in a line of text, and in `_meta["anthropic/resourceLinks"]` |
| `vercel-ai`, a plain tool | an object with the link and the name | the object in `structuredContent`, and as JSON text |
| `vercel-ai`, an MCP tool | a text and a `resource_link` | the text and a `resource-link` block |
| `openai-agents` | a line of text with the link | only that text |
| `pi` | a line of text with the link | only that text |

With OpenAI, don't return the link as a file or an image: OpenAI's servers then
download it themselves, your route refuses them, and the run fails.

The [example](packages/e2e/src/share-file/share-file.ts) has the tool, the route and
the client's check, with tests for the rules above and a run on each framework. A
program that changes the folder while the tool runs can trick the folder check, on every
system, so let nothing else change the folder during a run of the tool. The check is
strongest on Linux with its own file systems. There it needs `/proc`: without it, the
example refuses every file.

## Upstream SDK compatibility

Each framework package documents an **Upstream compatibility** table in its
README (generated by `scripts/render-compat.mjs` — never edited by hand). The
underlying contract has two layers:

- **The peer range is the enforced contract.** Each normalizer declares its
  upstream SDK as an *optional* peerDependency with an explicit range. With an
  SDK outside it, npm can refuse to install. The upper bound moves only after the
  **verification ritual** passes against the new upstream version: the
  fixture-drift gate (`scripts/check-fixture-drift.mjs`), the fixture test
  suite, and ideally a live conformance capture (`pnpm e2e:capture`).
- **The `verified` log is the evidence.** Every green ritual appends an entry
  to the facet's `sdk-surface.json#verified` ({ sdkVersion, date,
  silverprotocol, tier, evidence }) — with two honesty tiers, stated as
  `tier: "live"` (a live capture ran green at this sdkVersion within the
  entry's cohort) or `tier: "fixture"` (anything else, re-capture pending
  included), with the detail in the evidence text. The drift gate
  enforces freshness end to end: it asserts the newest entry matches the
  installed harness pin, that it declares a `tier`, that the manifest's
  `verifiedAt` agrees with it, and
  (by importing `render-compat.mjs`'s staleness check) that the rendered
  README tables are current — one gate, no separate step to forget.

A **nightly watchdog** (`.github/workflows/nightly-peer-check.yml`) closes the
loop from upstream's side: every night CI compares each facet's npm
`dist-tags.latest` against the declared peer range, force-installs latest via
pnpm override on a throwaway checkout, and runs the keyless gates against it —
filing a deduplicated issue when upstream moves out of range (`peer-drift`) or
an in-range release breaks the gates (`peer-compat`). A green night vouches
for import/type/wire-fixture compatibility only; live behavior remains the
ritual's job.

Compatibility is **wire-shape compatibility**, not compile compatibility: the
normalizers never import their SDK — they are hand-typed projections of the
verified wire. New mappings are additive and structural, so newer normalizer
versions keep handling older SDK wire. Against a *newer* SDK than verified,
unknown surface never crashes the normalizer, and the drift gate turns every
newly-appeared upstream field into a tracked triage disposition — carried
losslessly where a carry channel exists, and disclosed per-field in
`sdk-surface.json` where it does not. Version policy: widening verified
upstream support = minor; mapping fixes = patch; raising the peer *floor*
(dropping old upstream support) is the loud change and gets called out in the
release notes.
