/**
 * `@silverprotocol/richtext` — the headless rich-text block model for AgJSON
 * `text` content (workspace#8).
 *
 * Agents emit markdown in chat text (`**bold**`, lists, headings); every host
 * that renders an AgJSON stream needs the SAME answer to "what does this text
 * MEAN to a renderer". This package owns exactly that seam and nothing more:
 *
 *  - `parseRichText(text)` → a typed block/inline AST for the CONVERSATIONAL
 *    markdown subset: bold / italic / inline code / fenced code / lists /
 *    headings / links / pipe tables (plus explicit line breaks — chat prose
 *    is line-broken and a renderer that joins lines destroys it).
 *  - The SAFETY POLICY lives here, once. Raw HTML is NEVER interpreted — no
 *    HTML node type exists in the AST, so `<script>` in model output can only
 *    ever be literal text. Link `href` is populated ONLY for http/https/mailto
 *    targets; everything else (javascript:, data:, vbscript:, relative paths)
 *    parses as a link whose `href` is `undefined` — hosts get the styled text
 *    but nothing navigable. Rich HTML has its own channel (tool-result UI
 *    resources); chat text is untrusted model output.
 *  - STREAMING-TOLERANT by design: mid-stream input with unclosed markers
 *    (`**bol`, a dangling fence, half a link) parses to a stable AST that
 *    fails SOFT — the construct exists with `closed: false` and its partial
 *    content, never a throw, never a reshuffle of earlier siblings. Feed a
 *    growing buffer on every `text.delta` and re-parse: completed constructs
 *    never change shape; only the trailing OPEN construct extends (or
 *    disambiguates) as input arrives.
 *
 * NO components, NO styling, NO dependencies — hosts map the AST onto their
 * own renderers and design systems. Rendering rule for hosts: every string in
 * this AST (`text`, `code`) is literal content — render it as text content
 * (React children / RN <Text> / textContent), NEVER as markup.
 *
 * TABLES (typescript-sdk#23, downstream guuey#370) are the GFM pipe-table
 * subset: a header row, a delimiter row (`|---|:---:|---:|` — the alignment
 * source), then body rows; no cell spans, no block content inside cells.
 * The rules follow GFM where GFM has one and stay predictable for chat where
 * it doesn't:
 *  - a table is recognized when a delimiter row whose cell count equals the
 *    PRECEDING line's cell count arrives — that line becomes the header, any
 *    earlier lines of the same paragraph stay a paragraph (GFM);
 *  - both rows need at least one unescaped `|` — `Title\n---` never becomes
 *    a one-column table (and setext headings stay out of the subset);
 *  - outer pipes are optional; `\|` is the cell-pipe escape and becomes a
 *    literal `|` BEFORE inline parsing, so it works inside code spans (GFM);
 *  - the header's column count is the table's: a short body row is padded
 *    with empty cells, a long one drops its excess cells (GFM's rule — it is
 *    the one place this parser discards text, and it is what every GFM
 *    renderer the model was trained against does too);
 *  - the table ends at a blank line, a heading / fence / list line, or ANY
 *    line without an unescaped pipe (GFM would swallow pipe-less prose as a
 *    row; chat prose after a table is prose).
 *  Streaming: the delimiter row must be a COMPLETE line (followed by a
 *  newline) before the table forms — until then the header + partial
 *  delimiter are a two-line paragraph. That is a one-way disambiguation of
 *  the trailing open block, chosen over eager recognition so a half-typed
 *  `:-:` cell never flaps paragraph→table→paragraph. Body rows stream
 *  naturally: the last row is whatever has arrived, with its last cell's
 *  inline constructs `closed: false` as usual. A table has no closing marker
 *  (like a list), so it carries no `closed` flag.
 *
 * FENCES may be indented 0–3 spaces (CommonMark); a fence that continues a
 * list item may sit at the item's content column plus 0–3 (`1. Run:` then a
 * blank line and a fence indented 3). Up to the opening fence's indent is
 * stripped from every body line. Block content inside list items is out of
 * the subset, so a fence continuing an item ends the list and parses as a
 * top-level `code-fence` after it; a later item opens a new list whose
 * `start` keeps its number.
 *
 * LIST ITEMS hold inline content only. An indented line directly under an
 * item continues that item's inline content, joined by a `break` (the item's
 * lines parse as one inline run, so emphasis may span them); an unindented
 * line ends the list and starts a paragraph.
 *
 * LIMITS keep the work in proportion to the text's length, whatever the text:
 *  - emphasis and links nest at most 100 deep. Past that a marker is literal
 *    text, and a link is shown as it was written;
 *  - short table rows are padded with at most 10,000 empty cells per call, all
 *    tables together. The row that would pass that ends its table and is read
 *    as an ordinary line; a complete row never counts.
 *
 * Deliberately OUT of the v1 subset (parse as plain text; future spec-process
 * additions, not silent behavior): images, blockquotes, strikethrough,
 * autolinked bare URLs, nested lists (indented bullets FLATTEN into the open
 * list), block content inside list items, table cell spans, and `setext`
 * headings.
 */

// ─── AST types ────────────────────────────────────────────────────────────────

/** Inline content. `closed: false` marks a construct still open mid-stream. */
export type RichTextInline =
  | { type: "text"; text: string }
  /** Explicit line break — a single newline inside a paragraph/heading/item.
   *  Chat prose is line-broken; hosts map this to <br/> / "\n", never a space. */
  | { type: "break" }
  | { type: "strong"; children: RichTextInline[]; closed: boolean }
  | { type: "em"; children: RichTextInline[]; closed: boolean }
  | { type: "code"; code: string; closed: boolean }
  | {
      type: "link";
      children: RichTextInline[];
      /**
       * The navigable target — populated ONLY when the written target passed
       * the scheme allowlist (http:, https:, mailto:). `undefined` means
       * "style as a link if you like, but there is nothing safe to open".
       */
      href: string | undefined;
      /**
       * The target VERBATIM as written (lossless — may be a partial mid-stream
       * fragment or a rejected scheme). NEVER navigate to this; it exists for
       * audit/debug display only. `href` is the only navigable field.
       */
      rawHref: string;
      closed: boolean;
    };

export type RichTextListItem = { children: RichTextInline[] };

/** Column alignment from a table's delimiter row (`:--` / `:-:` / `--:`). */
export type RichTextTableAlign = "left" | "center" | "right";
/** One table cell — inline content only (no block content inside cells). */
export type RichTextTableCell = { children: RichTextInline[] };
/** One table row. `cells.length` always equals the table's column count. */
export type RichTextTableRow = { cells: RichTextTableCell[] };

/** Block content. Order is the render order. */
export type RichTextBlock =
  | { type: "paragraph"; children: RichTextInline[] }
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: RichTextInline[] }
  | {
      type: "code-fence";
      code: string;
      /** The info string's first word (```ts → "ts"), if any. */
      lang: string | undefined;
      closed: boolean;
    }
  | {
      type: "list";
      ordered: boolean;
      /** First item's number for an ordered list (1. / 3. …), else undefined. */
      start: number | undefined;
      items: RichTextListItem[];
    }
  | {
      type: "table";
      /**
       * Per-column alignment from the delimiter row, `undefined` where the
       * column declared none (`---`) — hand it straight to `textAlign`. Its
       * length is the table's column count; every row has exactly that many
       * cells.
       */
      align: (RichTextTableAlign | undefined)[];
      /** The header row (the line above the delimiter row). */
      header: RichTextTableRow;
      /** Body rows, in order. Mid-stream, the last row is the partial line so far. */
      rows: RichTextTableRow[];
    };

// ─── safety policy: link scheme allowlist ─────────────────────────────────────

// http/https/mailto ONLY. Case-insensitive; whitespace and control characters
// in the written target disqualify rather than get cleaned (a target that
// needs cleaning is not a target the model wrote cleanly).
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s\x00-\x1f]+$/i;

/** The one place the navigable-target decision is made (workspace#8 policy). */
function safeHref(raw: string): string | undefined {
  return SAFE_HREF.test(raw) ? raw : undefined;
}

// ─── inline parser ────────────────────────────────────────────────────────────
// Recursive descent with an explicit closer stack. `closers` is innermost-
// first; a delimiter run closes the innermost frame whose marker it matches
// exactly, else spends itself outward from the outermost frame it can close,
// and unwinds to the outermost frame it closed — the frames it skips over
// close as `closed: false` (fail-soft: `**a *b** c` closes the strong; the
// dangling em inside it stays open-but-stable).

type Closer = "**" | "__" | "*" | "_" | "]";

/** How deep emphasis and links nest; a deeper marker is literal text. */
const MAX_NESTING = 100;

/** One inline run: its text, and what is worked out once for the whole of it. */
interface InlineSource {
  readonly src: string;
  /**
   * For each position, where the text from there reaches the `]` that ends an
   * open link text, or -1 when no `]` is left for it. A `[text]` that ends the
   * input gives its own `]`: the "(" may still arrive, so that link is open
   * either way. Empty when `src` holds no `[`. It says whether a `[` starts a
   * link before anything inside is parsed, so nothing is parsed twice.
   */
  readonly closeAt: Int32Array;
  /** Where the delimiter run last measured ends, so a long run is measured once. */
  runEnd: number;
}

interface InlineResult {
  children: RichTextInline[];
  /** Index into `closers` of the OUTERMOST frame the ending delimiter run closed, or -1 for end-of-input. */
  closedBy: number;
  /**
   * Every `closers` index the run closed (a *** run can close an em AND its
   * strong at once) — each unwind level reads its own frame's flag from here.
   */
  closedIdxs: ReadonlySet<number>;
  /** Run characters consumed by those closes — the outermost consumer advances past them. */
  runConsumed: number;
  pos: number;
}

/** Shift a closer-index set down one stack level (drop this frame's own slot). */
function shiftIdxs(idxs: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  for (const i of idxs) if (i > 0) out.add(i - 1);
  return out;
}

function isWs(ch: string | undefined): boolean {
  return ch === undefined || ch === " " || ch === "\t" || ch === "\n";
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

// Flanking rules — the pragmatic subset of CommonMark's:
//  *  opens when followed by non-space; closes when preceded by non-space.
//  _  additionally must sit at a word BOUNDARY on its outer side, so
//     snake_case_identifiers in prose never italicize (the reason CommonMark
//     has the rule; agents emit identifiers constantly).
function canOpen(marker: Closer, prev: string | undefined, next: string | undefined): boolean {
  if (isWs(next)) return false;
  if (marker === "_" || marker === "__") return !isWordChar(prev);
  return true;
}
function canClose(marker: Closer, prev: string | undefined, next: string | undefined): boolean {
  if (isWs(prev)) return false;
  if (marker === "_" || marker === "__") return !isWordChar(next);
  return true;
}

// Backslash escapes: exactly ASCII punctuation (CommonMark's set) — `\*` is a
// literal asterisk; `\n` (the letter n) is just "\" + "n".
const ESCAPABLE = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");

/**
 * {@link InlineSource.closeAt}, filled from right to left: each position takes
 * the answer of the next one the parser would step to, which does not depend on
 * the emphasis open there.
 */
function bracketCloses(src: string): Int32Array {
  const n = src.length;
  const closeAt = new Int32Array(n + 1).fill(-1);
  const parenAt = new Int32Array(n + 1).fill(-1);
  let tick = -1;
  for (let i = n - 1; i >= 0; i--) {
    const ch = src[i];
    parenAt[i] = ch === ")" ? i : (parenAt[i + 1] ?? -1);
    let next = i + 1;
    if (ch === "]") {
      closeAt[i] = i;
      continue;
    }
    if (ch === "\\" && ESCAPABLE.has(src[i + 1] ?? "")) next = i + 2;
    else if (ch === "`") {
      next = tick === -1 ? n : tick + 1;
      tick = i;
    } else if (ch === "[") {
      const close = closeAt[i + 1] ?? -1;
      // A `[text](target)` is stepped over whole; one without its `)` takes the rest.
      if (close !== -1 && src[close + 1] === "(") next = (parenAt[close + 2] ?? -1) + 1 || n;
    }
    closeAt[i] = closeAt[next] ?? -1;
  }
  return closeAt;
}

const NO_BRACKETS = new Int32Array(0);

function parseInline(src: string): RichTextInline[] {
  return parseInlineFrom({ src, closeAt: src.includes("[") ? bracketCloses(src) : NO_BRACKETS, runEnd: 0 }, 0, []).children;
}

function parseInlineFrom(source: InlineSource, start: number, closers: Closer[]): InlineResult {
  const { src } = source;
  const children: RichTextInline[] = [];
  let buf = "";
  const flush = (): void => {
    if (buf.length > 0) {
      children.push({ type: "text", text: buf });
      buf = "";
    }
  };

  let pos = start;
  // End of a link nested past MAX_NESTING: up to there the text is literal.
  let literalEnd = start;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === undefined) break;

    if (pos < literalEnd && ch !== "\n") {
      buf += ch;
      pos += 1;
      continue;
    }

    // Backslash escape.
    if (ch === "\\") {
      const next = src[pos + 1];
      if (next !== undefined && ESCAPABLE.has(next)) {
        buf += next;
        pos += 2;
        continue;
      }
      buf += ch;
      pos += 1;
      continue;
    }

    // Explicit line break (paragraph lines are joined with "\n" upstream).
    if (ch === "\n") {
      flush();
      children.push({ type: "break" });
      pos += 1;
      continue;
    }

    // Inline code span — verbatim until the closing backtick (newlines
    // included: a span the stream hasn't closed yet swallows softly, and a
    // genuine multi-line span renders fine under code styling). No nested
    // markdown inside.
    if (ch === "`") {
      flush();
      const end = src.indexOf("`", pos + 1);
      if (end === -1) {
        children.push({ type: "code", code: src.slice(pos + 1), closed: false });
        pos = src.length;
        continue;
      }
      children.push({ type: "code", code: src.slice(pos + 1, end), closed: true });
      pos = end + 1;
      continue;
    }

    // Emphasis delimiters. Closing is checked BEFORE opening so `**bold**`'s
    // second ** seals rather than re-opens.
    if (ch === "*" || ch === "_") {
      const two = src.slice(pos, pos + 2);
      const double: Closer | undefined = two === "**" || two === "__" ? (two as Closer) : undefined;
      const single = ch as Closer;
      const prev = pos > 0 ? src[pos - 1] : undefined;

      // Measure the whole delimiter run, then choose the frames it closes
      // (link brackets bound the search — emphasis never closes across a `[`).
      // First the INNERMOST closeable frame whose marker IS the run: `**`
      // seals the strong inside `*a **b** c*` and the outer em stays open for
      // its own `*`; inside `**a *b** c` that frame is the strong, and the
      // em it skips dangles soft. Only a run no single frame matches is spent
      // across frames OUTERMOST-first: a *** run seals the em AND the strong.
      // The closure SET rides the unwind so every level marks its own
      // `closed` flag accurately.
      if (source.runEnd <= pos) {
        source.runEnd = pos + 1;
        while (src[source.runEnd] === ch) source.runEnd++;
      }
      const runLen = source.runEnd - pos;
      const nextAfterRun = src[pos + runLen];
      const bracket = closers.indexOf("]");
      const bound = bracket === -1 ? closers.length - 1 : bracket - 1;
      const closedIdxs = new Set<number>();
      // Whether the run may close is the same for every frame of its character.
      let budget = canClose(single, prev, nextAfterRun) ? runLen : 0;
      const closing = budget > 0;
      for (let ci = 0; closing && ci <= bound; ci++) {
        const m = closers[ci];
        if (m === undefined || m[0] !== ch || m.length !== runLen) continue;
        closedIdxs.add(ci);
        budget = 0;
        break;
      }
      for (let ci = bound; budget > 0 && ci >= 0; ci--) {
        const m = closers[ci];
        if (m === undefined || m[0] !== ch) continue;
        if (m.length > budget) continue;
        closedIdxs.add(ci);
        budget -= m.length;
      }
      if (closedIdxs.size > 0) {
        flush();
        return {
          children,
          closedBy: Math.max(...closedIdxs),
          closedIdxs,
          runConsumed: runLen - budget,
          pos,
        };
      }

      // Opening reads the longest marker (** before *); a double that cannot
      // open stays a literal double, never a half-open single.
      const marker: Closer = double ?? single;
      const next = src[pos + marker.length];
      if (closers.length < MAX_NESTING && canOpen(marker, prev, next)) {
        flush();
        const inner = parseInlineFrom(source, pos + marker.length, [marker, ...closers]);
        const node: RichTextInline =
          marker === "**" || marker === "__"
            ? { type: "strong", children: inner.children, closed: inner.closedIdxs.has(0) }
            : { type: "em", children: inner.children, closed: inner.closedIdxs.has(0) };
        children.push(node);
        if (inner.closedBy === 0) {
          // This frame is the OUTERMOST one the run closed — consume the
          // run's whole closed span here.
          pos = inner.pos + inner.runConsumed;
          continue;
        }
        if (inner.closedBy === -1) {
          // End of input — everything is flushed; this frame ends open too.
          pos = inner.pos;
          continue;
        }
        // The run reached an OUTER frame: keep unwinding (shift the set past
        // this frame's own stack slot).
        return {
          children,
          closedBy: inner.closedBy - 1,
          closedIdxs: shiftIdxs(inner.closedIdxs),
          runConsumed: inner.runConsumed,
          pos: inner.pos,
        };
      }
      buf += marker;
      pos += marker.length;
      continue;
    }

    // Link: [children](target). `[text]` followed by anything but "(" is the
    // literal bracket text it always was; `[text]` at END of input stays an
    // open link — the "(url)" may still be in flight (fail-soft, documented).
    if (ch === "[") {
      const close = source.closeAt[pos + 1] ?? -1;
      const paren = close === -1 ? undefined : src[close + 1];
      if (paren !== undefined && paren !== "(") {
        // `[text]` followed by something else — literal brackets.
        buf += "[";
        pos += 1;
        continue;
      }
      const targetEnd = paren === "(" ? src.indexOf(")", close + 2) : -1;
      if (closers.length >= MAX_NESTING) {
        literalEnd = targetEnd === -1 ? src.length : targetEnd + 1;
        continue;
      }
      flush();
      const inner = parseInlineFrom(source, pos + 1, ["]", ...closers]).children;
      if (paren === undefined) {
        // Input ended inside `[ …`, or exactly at `[text]` where the "(" may
        // still arrive — an open link with no target yet.
        children.push({ type: "link", children: inner, href: undefined, rawHref: "", closed: false });
        pos = src.length;
        continue;
      }
      if (targetEnd === -1) {
        // Target still streaming — style the text, expose NO href yet.
        children.push({ type: "link", children: inner, href: undefined, rawHref: src.slice(close + 2), closed: false });
        pos = src.length;
        continue;
      }
      // `(url "title")` tolerance: the target is the first whitespace-run-
      // delimited word; anything after it inside the parens is ignored.
      const rawHref = (src.slice(close + 2, targetEnd).trim().split(/\s+/)[0] ?? "");
      children.push({ type: "link", children: inner, href: safeHref(rawHref), rawHref, closed: true });
      pos = targetEnd + 1;
      continue;
    }

    // "]" only matters when a link frame is open.
    if (ch === "]" && closers.includes("]")) {
      const closerIdx = closers.indexOf("]");
      flush();
      return { children, closedBy: closerIdx, closedIdxs: new Set([closerIdx]), runConsumed: 1, pos };
    }

    buf += ch;
    pos += 1;
  }

  flush();
  return { children, closedBy: -1, closedIdxs: new Set(), runConsumed: 0, pos };
}

/**
 * Parse a single run of inline content (no block structure). Useful when a
 * host renders one-line strings (labels, list items it assembled itself).
 */
export function parseInlineRichText(text: string): RichTextInline[] {
  return parseInline(text);
}

// ─── block parser ─────────────────────────────────────────────────────────────

const FENCE_OPEN = /^( *)```+/;
const FENCE_CLOSE = /^( *)```+\s*$/;
/** Spaces a fence may be indented at top level (CommonMark: 0–3). */
const FENCE_MAX_INDENT = 3;
// `(?!\s)` in the three below keeps a line of many spaces from being tried at
// every split of them.
const HEADING = /^(#{1,6})\s+(?!\s)(.*)$/;
// Leading indent is ACCEPTED and flattened (nested lists are a documented
// future addition, not silent structure loss — the items are all kept, in
// order, in the one open list).
const BULLET = /^\s*[-*+]\s+(?!\s)(.*)$/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+(?!\s)(.*)$/;

/** The opening fence line's indent and info string, or undefined when `line` opens no fence. */
function fenceOpen(line: string): { indent: number; info: string } | undefined {
  const m = line.match(FENCE_OPEN);
  if (m === null) return undefined;
  const info = line.slice(m[0].length).trim();
  return /\s/.test(info) ? undefined : { indent: m[1]?.length ?? 0, info };
}

/**
 * Whether a fence line indented `indent` spaces opens (or closes) a fence:
 * 0–3 spaces anywhere, or the list item's content column plus 0–3 when it
 * continues an item (`itemCol` set).
 */
function fenceIndentOk(indent: number, itemCol: number | undefined): boolean {
  if (indent <= FENCE_MAX_INDENT) return true;
  return itemCol !== undefined && indent >= itemCol && indent <= itemCol + FENCE_MAX_INDENT;
}

/** Remove up to `n` leading spaces (CommonMark strips the fence's indent from its body). */
function stripIndent(line: string, n: number): string {
  let k = 0;
  while (k < n && line[k] === " ") k++;
  return line.slice(k);
}

// ── tables (GFM pipe subset) ──
// A delimiter cell: optional colon, one-or-more hyphens, optional colon.
const DELIMITER_CELL = /^(:?)-+(:?)$/;
/** How many empty cells one call adds to short rows. Without a limit a wide header and many short rows make their product. */
const MAX_PADDED_CELLS = 10_000;

/**
 * Split a line into raw (trimmed) cell strings on its UNESCAPED pipes, or
 * `undefined` when the line has none (then it is not a table row at all).
 * Splitting happens BEFORE inline parsing (GFM): `\|` is the cell-pipe
 * escape and is replaced by a literal `|` here so it survives even inside a
 * code span; every other backslash pair passes through untouched for the
 * inline parser to interpret. One outer leading/trailing pipe is structural
 * and dropped; anything between is content (empty cells included).
 */
function splitTableRow(line: string): string[] | undefined {
  const s = line.trim();
  const cells: string[] = [];
  let buf = "";
  let sawPipe = false;
  let endedWithPipe = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    endedWithPipe = false;
    if (ch === "\\" && i + 1 < s.length) {
      const next = s[i + 1];
      buf += next === "|" ? "|" : ch + next;
      i += 1;
      continue;
    }
    if (ch === "|") {
      sawPipe = true;
      endedWithPipe = true;
      cells.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (!sawPipe) return undefined;
  cells.push(buf);
  if (s.startsWith("|")) cells.shift();
  if (endedWithPipe) cells.pop();
  return cells.map((c) => c.trim());
}

/** The delimiter row's alignment vector, or `undefined` if any cell is not a delimiter cell. */
function delimiterAlignment(cells: string[]): (RichTextTableAlign | undefined)[] | undefined {
  if (cells.length === 0) return undefined;
  const out: (RichTextTableAlign | undefined)[] = [];
  for (const c of cells) {
    const m = c.match(DELIMITER_CELL);
    if (m === null) return undefined;
    const left = m[1] === ":";
    const right = m[2] === ":";
    out.push(left && right ? "center" : left ? "left" : right ? "right" : undefined);
  }
  return out;
}

/** Fit raw cells to the column count (GFM: pad short rows, drop excess) and inline-parse each. */
function tableRow(cells: string[], columns: number): RichTextTableRow {
  const fitted = cells.slice(0, columns);
  while (fitted.length < columns) fitted.push("");
  return { cells: fitted.map((c) => ({ children: parseInline(c) })) };
}

/**
 * Parse a chat text block into the rich-text AST. Pure and total: any string
 * (including any prefix of a longer one) parses without throwing.
 */
export function parseRichText(text: string): RichTextBlock[] {
  const blocks: RichTextBlock[] = [];
  const lines = text.split("\n");

  // Accumulators for the (single) open block.
  let para: string[] = [];
  // Items keep their raw lines until the list flushes: a continuation line
  // joins its item's inline run, so `**a` / `  b**` is one strong.
  let list: { ordered: boolean; start: number | undefined; items: string[][] } | undefined;
  let table: Extract<RichTextBlock, { type: "table" }> | undefined;
  let paddedCells = 0;
  // Content column of the last list item while a fence could still continue
  // it: set by an item line, kept across blank lines, cleared by anything else.
  let itemCol: number | undefined;

  const flushPara = (): void => {
    if (para.length > 0) {
      blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
      para = [];
    }
  };
  const flushList = (): void => {
    if (list !== undefined) {
      const items: RichTextListItem[] = list.items.map((lines) => ({ children: parseInline(lines.join("\n")) }));
      blocks.push({ type: "list", ordered: list.ordered, start: list.start, items });
      list = undefined;
    }
  };
  const flushTable = (): void => {
    if (table !== undefined) {
      blocks.push(table);
      table = undefined;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;

    // Any non-blank line ends a fence's chance to continue the last item;
    // an item line below sets it again.
    const contCol = itemCol;
    if (line.trim().length > 0) itemCol = undefined;

    // Fenced code — verbatim until the closing fence (or end of input:
    // closed:false, content-so-far intact).
    const fence = fenceOpen(line);
    const fenceIndent = fence?.indent ?? 0;
    if (fence !== undefined && fenceIndentOk(fenceIndent, contCol)) {
      flushPara();
      flushList();
      flushTable();
      const closeCol = fenceIndent > FENCE_MAX_INDENT ? contCol : undefined;
      const lang = fence.info.length > 0 ? fence.info : undefined;
      const body: string[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const l = lines[j];
        const close = l?.match(FENCE_CLOSE);
        if (close != null && fenceIndentOk(close[1]?.length ?? 0, closeCol)) {
          closed = true;
          break;
        }
        body.push(stripIndent(l ?? "", fenceIndent));
      }
      blocks.push({ type: "code-fence", code: body.join("\n"), lang, closed });
      i = j;
      continue;
    }

    if (line.trim().length === 0) {
      // A blank line keeps `itemCol`: a fence after it still continues the item.
      flushPara();
      flushList();
      flushTable();
      continue;
    }

    const heading = line.match(HEADING);
    if (heading !== null && heading[1] !== undefined) {
      flushPara();
      flushList();
      flushTable();
      const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: "heading", level, children: parseInline(heading[2] ?? "") });
      continue;
    }

    const ordered = line.match(ORDERED);
    const bullet = ordered === null ? line.match(BULLET) : null;
    if (ordered !== null || bullet !== null) {
      flushPara();
      flushTable();
      const isOrdered = ordered !== null;
      const content = (isOrdered ? ordered[2] : bullet?.[1]) ?? "";
      // A same-orderedness item continues the open list; a switch (1. → -)
      // closes it and opens the other kind.
      if (list !== undefined && list.ordered !== isOrdered) flushList();
      if (list === undefined) {
        list = {
          ordered: isOrdered,
          start: isOrdered && ordered[1] !== undefined ? parseInt(ordered[1], 10) : undefined,
          items: [],
        };
      }
      list.items.push([content]);
      itemCol = line.length - content.length;
      continue;
    }

    // An INDENTED line directly under an item (or under its continuation)
    // continues that item's inline content, joined by a `break` like a
    // paragraph's lines; the item's content column stays live for a fence.
    // An unindented line still ends the list (below).
    const lastItem = list?.items[list.items.length - 1];
    if (lastItem !== undefined && (line[0] === " " || line[0] === "\t")) {
      lastItem.push(line.replace(/^[ \t]+/, ""));
      itemCol = contCol;
      continue;
    }

    // Table rows (GFM pipe subset — see the module doc). An open table takes
    // every line with an unescaped pipe; a pipe-less line ends it and is
    // prose. A table OPENS when a complete delimiter row (a newline follows
    // it) matches the cell count of the line just above it: that line leaves
    // the open paragraph to become the header; the paragraph's earlier lines
    // flush as their own block.
    const cells = splitTableRow(line);
    if (table !== undefined) {
      const missing = cells === undefined ? 0 : Math.max(0, table.align.length - cells.length);
      if (cells !== undefined && paddedCells + missing <= MAX_PADDED_CELLS) {
        paddedCells += missing;
        table.rows.push(tableRow(cells, table.align.length));
        continue;
      }
      flushTable();
    } else if (cells !== undefined && para.length > 0 && i < lines.length - 1) {
      const align = delimiterAlignment(cells);
      const headerLine = para[para.length - 1];
      const headerCells = align !== undefined && headerLine !== undefined ? splitTableRow(headerLine) : undefined;
      if (align !== undefined && headerCells !== undefined && headerCells.length === align.length) {
        para.pop();
        flushPara();
        flushList();
        table = { type: "table", align, header: tableRow(headerCells, align.length), rows: [] };
        continue;
      }
    }

    // Plain prose. An unindented non-bullet line after a list ENDS the list
    // (predictable for chat; lazy continuation is not part of the v1 subset).
    flushList();
    para.push(line);
  }

  flushPara();
  flushList();
  flushTable();
  return blocks;
}

export default parseRichText;
