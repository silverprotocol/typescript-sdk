# @silverprotocol/richtext

The headless rich-text block model for AgJSON `text` content. Agents emit
markdown in chat (`**bold**`, lists, headings); this package turns that text
into a **typed AST** and owns the **safety policy** — once, for every host —
while rendering stays entirely yours.

- **Headless.** No components, no styling, no dependencies. You map the AST
  onto your own renderers and design tokens (React, React Native, DOM,
  terminal — anything).
- **Safe by construction.** Raw HTML is never interpreted: no HTML node type
  exists, so `<script>` in model output can only ever be literal text. Link
  `href` is populated only for `http:` / `https:` / `mailto:` targets —
  everything else (`javascript:`, `data:`, relative paths) parses as a link
  with `href: undefined`.
- **Streaming-tolerant.** Feed a growing buffer on every `text.delta` and
  re-parse: mid-stream input with unclosed markers (`**bol`, a dangling code
  fence, half a link) parses to a stable AST with `closed: false` on the open
  construct. Completed constructs never change shape.

## Install

```sh
npm install @silverprotocol/richtext
```

## Usage

```ts
import { parseRichText } from "@silverprotocol/richtext";

const blocks = parseRichText("- **12:00–2:00 PM** — Finish the pitch deck");
// [{ type: "list", ordered: false, items: [{ children: [
//    { type: "strong", children: [{ type: "text", text: "12:00–2:00 PM" }], closed: true },
//    { type: "text", text: " — Finish the pitch deck" },
// ] }] }]
```

Walk the `RichTextBlock[]` and map each node to your renderer. The one
rendering rule: every string in the AST (`text`, `code`) is **literal
content** — render it as text content (React children / RN `<Text>` /
`textContent`), never as markup.

### The subset

Blocks: paragraphs (single newlines become explicit `break` nodes — chat prose
is line-broken), headings (`#`–`######`), fenced code (with language tag),
flat ordered/unordered lists, pipe tables (GFM subset). Inline: `**strong**`,
`*em*` / `_em_`, `` `code` ``, `[links](https://…)`, backslash escapes. A
delimiter run closes the innermost open emphasis whose marker it matches
exactly; a run no single marker matches (`***`) closes outward from the
outermost frame it can, so `*a **b** c*` is an em holding a strong and
`*a **b***` closes both.

A fence may be indented 0–3 spaces, or sit at a list item's content column
(plus 0–3) to continue that item. List items hold inline content only, so a
fence that continues an item closes the list and follows it as a top-level
`code-fence` block; a later item opens a new list that keeps its number.

An indented line directly under a list item continues that item: its text
joins the item's inline content after a `break`, and emphasis may span the
lines. That includes a table or heading line indented under an item, which
is block content inside an item and stays text. An unindented line ends the
list and starts a paragraph.

Deliberately out of v1 (parses as plain text): images, blockquotes,
strikethrough, autolinked bare URLs, nested lists, block content inside list
items, table cell spans, raw HTML (permanently).

### Tables

The GFM pipe-table subset — a header row, a delimiter row, body rows:

```ts
parseRichText("| # | Task |\n|:-:|------|\n| 1 | **Ship** it |");
// [{ type: "table",
//    align: ["center", undefined],          // per column, from the delimiter row
//    header: { cells: [{ children: [{ type: "text", text: "#" }] }, …] },
//    rows: [{ cells: [{ children: [{ type: "text", text: "1" }] },
//                     { children: [{ type: "strong", … }, { type: "text", text: " it" }] }] }] }]
```

The header fixes the column count: every row has exactly `align.length`
cells (short rows are padded with empty cells, long rows drop the excess —
GFM's rule). Outer pipes are optional, `\|` is the cell-pipe escape (it works
inside code spans), and cells hold inline content only. A table ends at a
blank line, another block, or any line without a pipe. While streaming, the
delimiter row has to complete (a newline follows it) before the table forms —
until then the header and the half-typed delimiter are an ordinary two-line
paragraph, so a renderer never sees a table flap back into prose.

### Streaming

```ts
parseRichText("**bol");
// [{ type: "paragraph", children: [
//    { type: "strong", children: [{ type: "text", text: "bol" }], closed: false },
// ] }]
```

`closed: false` is the signal — style it optimistically or plainly, your call;
when the closing marker arrives, the same node completes in place.

### Limits

Parsing time grows in step with the text's length, whatever the text holds. Two
limits make that so, and ordinary text reaches neither:

- **Emphasis and links nest at most 100 deep.** A marker nested deeper is literal
  text, though a closing marker there can still close the outermost ones. A link
  nested deeper is shown as it was written.
- **One call adds at most 10,000 empty cells to short table rows,** for all its
  tables together. A row that would pass that ends its table and is read as
  ordinary lines again, and later short rows in the same text can meet the same
  limit. Rows with all their cells never count.

While a message streams you parse the whole text again on each delta, so the total
work still grows faster than the message. For very long messages, parse on a timer
or once per frame instead of on every delta.

Spec: [silverprotocol.io/AgJSON](https://silverprotocol.io/AgJSON) — proposed
in [workspace#8]; the AST is protocol-adjacent (it defines what a `text`
block's content means to a renderer), presentation is host business.
