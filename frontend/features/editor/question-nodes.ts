/**
 * Block mapping — one place where a generated question becomes editor nodes.
 *
 * There were three copies of this conversion inside `tiptap-editor.tsx`: the
 * initial-content path (Set B / Set C), the `questionsToAppend` path (live
 * auto-insert) and the `sectionsToAppend` path (review tray / comparison
 * workspace). They drifted, which is how a question could render one way when
 * streamed and another way when loaded from a saved set. Everything now routes
 * through `buildQuestionBlock` here.
 *
 * The MCQ rule lives here too. A multiple-choice question is not a paragraph
 * that happens to start with "A." — it is a `questionBlock` carrying
 * `questionType: "MCQ"` whose options are an `orderedList`, which is what the
 * MCQ toolbar preset inserts and what `.question-body ol li::before` styles as
 * "(A) (B) (C) (D)". Generated MCQs frequently arrive with their options
 * written into the stem text instead of the `options` array; `splitStemAndOptions`
 * pulls them back out so both sources produce the same block.
 */

import { typesetIndices } from "./subscripts";

// LaTeX delimiter contract (matches the LLM prompt directive in
// generation_router.py): inline math = \( ... \), display math = \[ ... \].
// $...$ is also accepted as a tolerant fallback because the editor's existing
// `$x$` InputRule already trained users on it; we transform it into the same
// inlineMath node so the rendered output is consistent.
const DISPLAY_MATH_RE = /\\\[([\s\S]+?)\\\]/g;
const INLINE_MATH_RE = /\\\(([\s\S]+?)\\\)|\$([^\n$]+?)\$/g;

/**
 * One option line: "A. text", "(a) text", "A) text", "1. text".
 * The label must be followed by a separator AND whitespace, so a sentence
 * beginning "A wire carries…" is never mistaken for option A.
 */
const OPTION_LINE_RE = /^\s*\(?\s*([A-Da-d]|[1-4])\s*[.)\]]\s+(\S.*)$/;

/** Sequences an option label can legally follow. */
const OPTION_SEQUENCES = [
  ["A", "B", "C", "D"],
  ["a", "b", "c", "d"],
  ["1", "2", "3", "4"],
];

/**
 * Question types whose body legitimately contains lettered or numbered parts
 * that are NOT top-level options: a reading passage's sub-questions, a grammar
 * task set's twelve items, an extract's four parts, a case study's (i)/(ii).
 * Pulling those apart would shred the question, so option extraction is
 * skipped entirely for them.
 */
const COMPOSITE_TYPES = new Set([
  "READING_COMP",
  "GRAMMAR",
  "CASE_STUDY",
  "CASE_STUDY_MATHS",
  "DATA_INTERPRETATION",
  "EXTRACT_PROSE",
  "EXTRACT_POETRY",
  "ANALYTICAL_PARAGRAPH",
  "LETTER",
  "COMPOSITION",
  "SOURCE_BASED",
  "PASSAGE_UNSEEN",
]);

/** Types that are option-bearing by definition. */
const OPTION_TYPES = new Set([
  "MCQ",
  "MCQ_SINGLE",
  "MCQ_MULTI",
  "ASSERTION_REASON",
  "TRUE_FALSE",
  "MULTIPLE_CHOICE",
]);

const normalizeType = (raw: unknown) =>
  String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");

export function isCompositeQuestionType(type: unknown): boolean {
  return COMPOSITE_TYPES.has(normalizeType(type));
}

export function isOptionBearingType(type: unknown): boolean {
  return OPTION_TYPES.has(normalizeType(type));
}

// ── Inline / display math ───────────────────────────────────────────────

export function buildInlineRun(text: string): any[] {
  const out: any[] = [];
  let cursor = 0;
  INLINE_MATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_MATH_RE.exec(text))) {
    if (m.index > cursor) {
      out.push({ type: "text", text: text.slice(cursor, m.index) });
    }
    const latex = (m[1] ?? m[2] ?? "").trim();
    if (latex) {
      out.push({ type: "inlineMath", attrs: { latex } });
    }
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length) {
    out.push({ type: "text", text: text.slice(cursor) });
  }
  return out.length > 0 ? out : [{ type: "text", text }];
}

/** A table row as the generator writes it: `| cell | cell |`. */
const TABLE_ROW_RE = /^\|(.+)\|$/;
/** A Markdown header separator, `|---|:---:|`, which prints as nothing. */
const TABLE_SEPARATOR_RE = /^\|[\s:|-]+\|$/;

/**
 * A run of `| … |` lines as a table node.
 *
 * The first row is a header only when a separator row follows it, as in
 * Markdown; a table written without one is all body cells. Ragged rows are
 * padded to the widest, because a table whose rows disagree on width is not a
 * valid table node.
 */
function buildTableNode(rows: string[]): any {
  const hasHeader = rows.length > 1 && TABLE_SEPARATOR_RE.test(rows[1]);
  const cells = rows
    .filter((row) => !TABLE_SEPARATOR_RE.test(row))
    .map((row) => splitTableCells(row));
  const width = Math.max(...cells.map((row) => row.length));
  return {
    type: "table",
    content: cells.map((row, rowIndex) => ({
      type: "tableRow",
      content: Array.from({ length: width }, (_, column) => {
        const isHeader = hasHeader && rowIndex === 0;
        return {
          type: isHeader ? "tableHeader" : "tableCell",
          content: [cellParagraph(row[column] ?? "", isHeader)],
        };
      }),
    })),
  };
}

/** The maths spans in a cell: a bar inside one is part of the equation. */
const CELL_MATH_RE = /\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]/g;

/**
 * The cells of one `| … |` row.
 *
 * A bar inside `\( … \)` (`\( |x| \)`) or escaped as `\|` belongs to its cell
 * rather than ending it; an unclosed maths span cannot swallow the rest of the
 * row. The backend's `split_cells` follows the same rules.
 */
export function splitTableCells(row: string): string[] {
  let body = row.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);

  const split = (protectMath: boolean): string[] | null => {
    const cells: string[] = [];
    let current = "";
    let closing: string | null = null;
    for (let i = 0; i < body.length; ) {
      const pair = body.slice(i, i + 2);
      if (protectMath && closing === null && (pair === "\\(" || pair === "\\[")) {
        closing = pair === "\\(" ? "\\)" : "\\]";
        current += pair;
        i += 2;
      } else if (closing !== null && pair === closing) {
        closing = null;
        current += pair;
        i += 2;
      } else if (pair === "\\|") {
        current += pair;
        i += 2;
      } else if (body[i] === "|" && closing === null) {
        cells.push(current.trim());
        current = "";
        i += 1;
      } else {
        current += body[i];
        i += 1;
      }
    }
    if (closing !== null) return null;
    cells.push(current.trim());
    return cells;
  };

  return split(true) ?? split(false) ?? [body.trim()];
}

/** `\|` is how a literal bar travels in a cell; outside maths it is just "|". */
function unescapeBars(text: string): string {
  let out = "";
  let cursor = 0;
  CELL_MATH_RE.lastIndex = 0;
  for (let m = CELL_MATH_RE.exec(text); m; m = CELL_MATH_RE.exec(text)) {
    out += text.slice(cursor, m.index).replace(/\\\|/g, "|") + m[0];
    cursor = m.index + m[0].length;
  }
  return out + text.slice(cursor).replace(/\\\|/g, "|");
}

/**
 * A cell that holds a figure: a short run with a digit in it (a frequency, a
 * class interval) or nothing but one equation (`\( \frac{0+10}{2} \)`, whose
 * source is long however small it prints). Figures and headers are centred so
 * a column lines up under its heading; the backend writes answer-script tables
 * with the same rule.
 */
function isNumericLike(text: string): boolean {
  const onlyAnEquation =
    /^\\\([\s\S]+\\\)$/.test(text) && (text.match(/\\\(/g) ?? []).length === 1;
  return onlyAnEquation || (text.length <= 18 && /\d/.test(text));
}

function cellParagraph(text: string, isHeader: boolean): any {
  const shown = unescapeBars(text);
  const paragraph: any = { type: "paragraph" };
  if (isHeader || isNumericLike(shown)) paragraph.attrs = { textAlign: "center" };
  if (shown) paragraph.content = buildInlineRun(shown);
  return paragraph;
}

/**
 * The longest paragraph that is sure to fit on one page, in characters.
 *
 * Pagination breaks only between blocks, so a paragraph taller than a page is
 * clipped at its edge. At the paper's measure (~75 characters a line, 24px
 * lines, ~1,000px of page) a page holds about 3,000 characters of plain text;
 * this leaves room for the question frame and a line or two above it.
 */
const MAX_PARAGRAPH_CHARS = 1800;

/**
 * Split an over-long paragraph at sentence ends into pieces that each fit.
 * A passage copied whole from a chapter is the usual culprit. A paragraph
 * with no sentence end to split at is left as it is.
 */
function splitLongParagraph(line: string): string[] {
  if (line.length <= MAX_PARAGRAPH_CHARS) return [line];
  const sentences = line.match(/[^.!?]+(?:[.!?]+["'”’)]*\s*|$)/g) ?? [line];
  const pieces: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && (current + sentence).length > MAX_PARAGRAPH_CHARS * 0.75) {
      pieces.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces.length > 1 ? pieces : [line];
}

function pushTextBlocks(chunk: string, blocks: any[]) {
  const lines = chunk
    .split(/\n{2,}|\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap(splitLongParagraph);

  let tableRun: string[] = [];
  const flushTable = () => {
    // A single barred line is prose that happens to contain a bar.
    if (tableRun.length >= 2) {
      blocks.push(buildTableNode(tableRun));
    } else {
      for (const line of tableRun) {
        blocks.push({ type: "paragraph", content: buildInlineRun(line) });
      }
    }
    tableRun = [];
  };

  for (const line of lines) {
    if (TABLE_ROW_RE.test(line)) {
      tableRun.push(line);
      continue;
    }
    flushTable();
    blocks.push({ type: "paragraph", content: buildInlineRun(line) });
  }
  flushTable();
}

/**
 * What subject a question belongs to, which decides how far "x1" is trusted to
 * be an index (see `subscripts.ts`). The pipeline stamps it on every question.
 */
function subjectOf(question: { metadata?: Record<string, any> | null }): string {
  return String(question.metadata?.subject ?? "");
}

/**
 * A question's text as editor blocks. Indexed variables are typeset first, on
 * the whole text, so a `(x1, y1)` in one line vouches for an `x1` in the next;
 * the backend scrubs what it generates, and this catches what it did not (a
 * question banked earlier, or one that came by another route).
 */
export function buildQuestionContentNodes(content: string, subject?: string) {
  const raw = typesetIndices(String(content || ""), subject);
  if (!raw.trim()) {
    return [{ type: "paragraph" }];
  }

  // First split out display-math segments as standalone block nodes; the
  // remaining string is processed paragraph-by-paragraph with inline math.
  const blocks: any[] = [];
  let cursor = 0;
  DISPLAY_MATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DISPLAY_MATH_RE.exec(raw))) {
    if (m.index > cursor) {
      pushTextBlocks(raw.slice(cursor, m.index), blocks);
    }
    const latex = (m[1] ?? "").trim();
    if (latex) {
      blocks.push({ type: "mathBlock", attrs: { latex, displayMode: true } });
    }
    cursor = m.index + m[0].length;
  }
  if (cursor < raw.length) {
    pushTextBlocks(raw.slice(cursor), blocks);
  }

  return blocks.length > 0 ? blocks : [{ type: "paragraph" }];
}

// ── Option extraction ───────────────────────────────────────────────────

/**
 * Split a question stem from options the generator wrote into the stem text.
 *
 * Only a trailing, contiguous, correctly-sequenced run of 2–6 option lines
 * counts. Every one of those conditions is load-bearing:
 *
 *  • trailing + contiguous — "A." mid-paragraph is prose, not an option;
 *  • sequenced from the first label — guards against a stem that ends with a
 *    parenthetical "(a) note" or two unrelated lettered asides;
 *  • 2–6 — an MCQ has four options, an assertion-reason four, a true/false
 *    two; twelve "options" means we are looking at a grammar task set;
 *  • short lines — a 400-word paragraph starting "D. " is not an option.
 *
 * Returns the original stem and an empty array when the text does not hold a
 * clean option block, so the caller can fall back to whatever `options` the
 * backend sent.
 */
export function splitStemAndOptions(content: string): {
  stem: string;
  options: string[];
} {
  const raw = String(content || "");
  const lines = raw.split(/\r?\n/);
  if (lines.length < 3) return { stem: raw, options: [] };

  // Walk backwards over the trailing option-shaped lines.
  const trailing: { label: string; text: string }[] = [];
  let index = lines.length - 1;
  for (; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.trim()) {
      // A blank line ends the run only once we have started collecting.
      if (trailing.length > 0) break;
      continue;
    }
    const match = OPTION_LINE_RE.exec(line);
    if (!match) break;
    if (match[2].length > 200) break;
    trailing.unshift({ label: match[1], text: match[2].trim() });
    if (trailing.length > 6) break;
  }

  if (trailing.length < 2 || trailing.length > 6) {
    return { stem: raw, options: [] };
  }

  const sequence = OPTION_SEQUENCES.find((s) => s[0] === trailing[0].label);
  if (!sequence) return { stem: raw, options: [] };
  const followsSequence = trailing.every(
    (item, i) => i < sequence.length && item.label === sequence[i],
  );
  if (!followsSequence) return { stem: raw, options: [] };

  const stem = lines.slice(0, index + 1).join("\n").trim();
  if (!stem) return { stem: raw, options: [] };

  return { stem, options: trailing.map((t) => t.text) };
}

/**
 * The options an inserted question should carry, and the stem left over.
 *
 * The backend's `options` array wins when it has one — it is the structured
 * source of truth. Extraction from the stem is the fallback for the common
 * case where the model wrote the options into the question text instead.
 * When BOTH are present the stem copy is still removed, otherwise the paper
 * prints every option twice.
 */
export function resolveStemAndOptions(question: {
  content?: string;
  options?: string[] | null;
  type?: string;
}): { stem: string; options: string[] } {
  const content = String(question?.content || "");
  const supplied = (question?.options || []).filter(
    (o) => String(o || "").trim().length > 0,
  );

  // True/False renders its own wording; a composite question's lettered parts
  // belong to its sub-questions, not to the question itself.
  if (
    normalizeType(question?.type) === "TF" ||
    isCompositeQuestionType(question?.type)
  ) {
    return { stem: content, options: supplied.length > 0 ? supplied : [] };
  }

  const extracted = splitStemAndOptions(content);
  if (extracted.options.length === 0) {
    return { stem: content, options: supplied };
  }

  // Options existed in both places — keep the structured ones, drop the
  // duplicated copy from the stem.
  return {
    stem: extracted.stem,
    options: supplied.length >= extracted.options.length ? supplied : extracted.options,
  };
}

// ── Figures ─────────────────────────────────────────────────────────────

// Insertion guard for generated figures. We accept ONLY a `data:` URL (the
// validated inline-SVG figure pipeline emits these) or an absolute http(s)://
// URL. Relative paths are also accepted because the FloatImage NodeView
// resolves them against the Django origin at render time. Any other shape
// (blank, "null"/"undefined" literals, hallucinated URLs the backend already
// rejected) produces an empty src that renders as a broken-image icon — in
// that case we skip the floatImage entirely and let the question stem speak
// for itself, matching the backend's "text-self-contained on retry" contract.
export function buildFigureNode(imageUrl: string | undefined | null, alt?: string | null) {
  const src = String(imageUrl || "").trim();
  if (!src) return null;
  const lower = src.toLowerCase();
  if (lower === "null" || lower === "undefined") return null;
  const isUsable =
    src.startsWith("data:") ||
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    src.startsWith("/");
  if (!isUsable) return null;
  return {
    type: "floatImage",
    // `alt` is the teacher's own description of the picture when they gave one.
    attrs: { src, alt: String(alt || ""), align: "center", width: 320 },
  };
}

// ── The block ───────────────────────────────────────────────────────────

export interface InsertableQuestion {
  content: string;
  /** The runtime shape the block is laid out as. */
  type?: string;
  /** The catalogue type, when the generator knows it. */
  typeCode?: string;
  options?: string[] | null;
  answer?: string;
  marks?: number;
  image_url?: string;
  /** What the picture shows, for a screen reader. */
  image_alt?: string;
  /** Further pictures after `image_url`, in order (an imported question can carry several). */
  images?: { url: string; alt?: string }[];
  metadata?: Record<string, any> | null;
}

/**
 * Build the `questionBlock` node for one generated question.
 *
 * `questionType` is resolved from the payload rather than guessed from the
 * presence of options alone, so an assertion-reason or true/false question
 * keeps its own identity. `slotMeta` carries the blueprint provenance the
 * "Replace question" action needs to regenerate exactly this slot; it is
 * stringified because ProseMirror attributes must survive an HTML round trip.
 */
export function buildQuestionBlock(question: InsertableQuestion): any {
  const { stem, options } = resolveStemAndOptions(question);
  const subject = subjectOf(question);
  const content: any[] = buildQuestionContentNodes(stem, subject);

  const figureNode = buildFigureNode(question.image_url, question.image_alt);
  if (figureNode) content.push(figureNode);
  for (const image of question.images ?? []) {
    const extra = buildFigureNode(image.url, image.alt);
    if (extra) content.push(extra);
  }

  const declaredType = normalizeType(question.type);
  const hasOptions = options.length > 0 && declaredType !== "TF";

  if (hasOptions) {
    content.push({
      type: "orderedList",
      content: options.map((opt: string) => ({
        type: "listItem",
        content: [
          { type: "paragraph", content: buildInlineRun(typesetIndices(opt, subject)) },
        ],
      })),
    });
  }

  const questionType =
    declaredType || (hasOptions ? "MCQ" : "SHORT");

  return {
    type: "questionBlock",
    attrs: {
      marks: question.marks || 1,
      questionType,
      typeCode: String(question.typeCode ?? question.metadata?.typeCode ?? ""),
      slotMeta: buildSlotMeta(question),
    },
    content,
  };
}

/** The pieces of a composite question, as sent in `metadata.composite`. */
interface CompositeParts {
  preamble: string;
  body: string[];
  subQuestions: string[];
}

function readCompositeParts(question: InsertableQuestion): CompositeParts | null {
  const raw = question.metadata?.composite;
  if (!raw || typeof raw !== "object") return null;

  const asLines = (value: unknown) =>
    (Array.isArray(value) ? value : [])
      .map((entry) => String(entry ?? "").trim())
      .filter(Boolean);

  const preamble = String(raw.preamble ?? "").trim();
  const body = asLines(raw.body);
  const subQuestions = asLines(raw.subQuestions);

  // A composite with nothing after the preamble is just an ordinary question;
  // splitting it would only cost it its marks cell.
  if (body.length === 0 && subQuestions.length === 0) return null;
  return { preamble, body, subQuestions };
}

/**
 * A composite-type question that arrived as one flat string — no
 * `metadata.composite` — split on its blank lines into the same pieces.
 *
 * Not every generator sends the pieces: a seen extract with an OR alternative
 * came through as 4,000 characters of passage, questions, "OR" and a second
 * passage in one `content`. As a single block it is taller than a page, and
 * pagination, which only breaks between a page's blocks, clipped it at the
 * page edge. Split, it is the run every other composite already is, and it
 * flows across pages paragraph by paragraph.
 *
 * Only for types that are composite anyway, so the head is framed with its
 * run (`groupQuestionRuns`) and an ordinary question keeps its single block.
 */
function splitFlatComposite(question: InsertableQuestion): CompositeParts | null {
  if (!isCompositeQuestionType(question.type)) return null;
  const chunks = String(question.content || "")
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  if (chunks.length < 2) return null;
  return { preamble: chunks[0], body: [], subQuestions: chunks.slice(1) };
}

/**
 * Every editor node one generated question becomes.
 *
 * Ordinary questions are a single `questionBlock` — one node, as before. A
 * composite (an unseen passage, a grammar task set) is instead emitted as a
 * RUN of sibling page-level blocks: a numbered head carrying the marks and the
 * slot provenance, then the passage body and each sub-question as plain
 * paragraphs.
 *
 * The run is the point. `pagination-engine.ts` breaks a page only *between*
 * a page's top-level children — `splitPageAtIndex` works on `pageNode.child(i)`
 * and never descends — so a 400-word passage inside one block has no seam to
 * break at and is clipped at the page edge. As siblings, the same passage
 * flows onto the next page paragraph by paragraph.
 *
 * Only the head is a `questionBlock`, which keeps `updateQuestionNumbers`
 * honest: the composite consumes exactly one question number, as it did when
 * it was one node, instead of renumbering every sub-question as a question in
 * its own right. The sub-questions keep the "(i) … [2]" labels the backend
 * already renders into their text.
 */
export function buildQuestionBlocks(question: InsertableQuestion): any[] {
  const parts = readCompositeParts(question) ?? splitFlatComposite(question);
  if (!parts) return [buildQuestionBlock(question)];

  // `options` is dropped from the head: a composite's choices belong to its
  // individual sub-questions, whose text already carries them.
  const head = buildQuestionBlock({
    ...question,
    content: parts.preamble,
    options: [],
  });
  const subject = subjectOf(question);
  return [
    head,
    ...parts.body.flatMap((chunk) => buildQuestionContentNodes(chunk, subject)),
    ...parts.subQuestions.flatMap((chunk) =>
      buildQuestionContentNodes(compactSubQuestionOptions(chunk), subject),
    ),
  ];
}

// ── Compact sub-question options ────────────────────────────────────────

/** Gap between options packed onto one line. Em spaces, because ordinary
 *  spaces collapse in saved HTML and in the Word export. */
const OPTION_GAP = "\u2003\u2003\u2003";
/** Roughly what fits on one line of the question column, in characters. */
const LINE_BUDGET = 64;
/** The longest option that still pairs with another on one line. */
const PAIR_BUDGET = 30;

/**
 * Pack a sub-question's options onto fewer lines.
 *
 * Inside a composite (a grammar task set, a passage's MCQs) each option is a
 * text line of its own — "A. many", "B. much" — so four one-word options took
 * four lines, and a twelve-item grammar set ran across pages. Short options
 * now share a line: all four when they fit, else two per line, the way a
 * printed paper sets them. Long options keep a line each, since packing those
 * would only wrap them mid-option.
 *
 * Only a trailing run of lines labelled in sequence (A–D, a–d, 1–4, with or
 * without brackets) counts as options, so a sub-question's own text is never
 * mistaken for one. A top-level MCQ does not come through here: its options
 * are a list, which the editor's CSS already lays out in columns.
 */
export function compactSubQuestionOptions(chunk: string): string {
  const lines = chunk.split("\n");
  let start = lines.length;
  while (start > 1 && OPTION_LINE_RE.test(lines[start - 1])) start -= 1;
  const options = lines.slice(start).map((line) => line.trim());
  if (options.length < 2 || options.length > 6) return chunk;

  const labels = options.map((line) => OPTION_LINE_RE.exec(line)?.[1] ?? "");
  const inSequence = OPTION_SEQUENCES.some((sequence) =>
    labels.every((label, index) => label === sequence[index]),
  );
  if (!inSequence) return chunk;

  const longest = Math.max(...options.map((option) => option.length));
  const total =
    options.reduce((sum, option) => sum + option.length, 0) +
    (options.length - 1) * OPTION_GAP.length * 2;

  let rows: string[];
  if (total <= LINE_BUDGET) {
    rows = [options.join(OPTION_GAP)];
  } else if (longest <= PAIR_BUDGET) {
    rows = [];
    for (let i = 0; i < options.length; i += 2) {
      rows.push(options.slice(i, i + 2).join(OPTION_GAP));
    }
  } else {
    return chunk;
  }
  return [...lines.slice(0, start), ...rows].join("\n");
}

/** Blocks that can never be part of a preceding composite's run. */
const STRUCTURAL_BLOCKS = new Set([
  "questionBlock",
  "groupedQuestionBlock",
  "questionGroupBlock",
  "sectionBlock",
  "instructionBlock",
  "paperHeaderBlock",
  "pageBreak",
]);

/**
 * Join a composite head to its following passage/sub-question blocks. Callers
 * flatten pages first: a page boundary must not detach part of a question.
 * Structural blocks still delimit questions, including within OR groups.
 * This also recognises saved papers created before composite framing existed.
 */
export function groupQuestionRuns<T>(
  nodes: readonly T[],
  describe: (node: T) => { type: string; questionType?: unknown },
): { head: T; body: T[] }[] {
  const runs: { head: T; body: T[] }[] = [];
  let composite: { head: T; body: T[] } | null = null;
  for (const node of nodes) {
    const { type, questionType } = describe(node);
    if (composite && !STRUCTURAL_BLOCKS.has(type)) {
      composite.body.push(node);
      continue;
    }
    const run = { head: node, body: [] as T[] };
    runs.push(run);
    composite = (type === "questionBlock" || type === "groupedQuestionBlock") &&
      isCompositeQuestionType(questionType) ? run : null;
  }
  return runs;
}

/**
 * How far a composite question extends past its head block.
 *
 * A composite is a run of siblings with no wrapper node to delimit it, so its
 * end is found structurally: everything after the head that is not itself a
 * numbered or structural block belongs to it. That survives editing — a
 * teacher who adds or deletes a passage paragraph does not invalidate it,
 * which a stored length would.
 */
export function compositeRunSize(parent: any, headIndex: number): number {
  let size = parent.child(headIndex).nodeSize;
  for (let i = headIndex + 1; i < parent.childCount; i += 1) {
    const name = parent.child(i).type?.name;
    if (STRUCTURAL_BLOCKS.has(name)) break;
    size += parent.child(i).nodeSize;
  }
  return size;
}

/**
 * Blueprint provenance for one inserted question, as a JSON string.
 *
 * This is what makes "Replace question" possible from inside the editor: the
 * node remembers which slot it filled, so a replacement can be generated with
 * the same marks, type, section, chapter and generator without regenerating
 * anything else. Returns "" when the payload carries no metadata (a
 * hand-written question), and the Replace control then stays hidden.
 */
export function buildSlotMeta(question: InsertableQuestion): string {
  const meta = question.metadata || {};
  const slotIndex = Number(meta.slotIndex);
  if (!Number.isFinite(slotIndex)) return "";

  const payload = {
    slotIndex,
    section: meta.section ?? "",
    marks: Number(question.marks ?? meta.marks ?? 1),
    type: question.type ?? "",
    // The catalogue type and attributes, so an ordinary swap keeps the
    // variant: another odd-one-out, not any MCQ.
    typeCode: question.typeCode ?? meta.typeCode ?? "",
    hots: Boolean(meta.hots),
    competency: Boolean(meta.competency),
    generator: meta.generator ?? "question_pool",
    assetType: meta.assetType ?? "",
    chapter: meta.inferredChapter ?? meta.chapterTitle ?? "",
    topic: meta.inferredTopic ?? "",
    difficulty: meta.difficulty ?? "",
    poolId: meta.poolId ?? "",
    questionId: meta.questionId ?? "",
    subject: meta.subject ?? "",
  };

  try {
    return JSON.stringify(payload);
  } catch {
    return "";
  }
}

/**
 * What the paper is currently worth.
 *
 * An OR group is ONE question the student answers, so its branches must be
 * counted once — summing every `questionBlock` would report a 80-mark paper as
 * 100. Counted from the document rather than from the blueprint because the
 * teacher has been editing it, and the number that matters is the one on the
 * page in front of them.
 */
export function paperTotalMarks(editor: any): number {
  let total = 0;

  const marksOf = (node: any) => Number(node.attrs?.marks ?? 0) || 0;

  editor.state.doc.descendants((node: any) => {
    const name = node.type?.name;

    if (name === "questionGroupBlock") {
      // The branches are alternatives; the first one that carries marks
      // speaks for the whole group.
      for (let i = 0; i < node.childCount; i += 1) {
        const marks = marksOf(node.child(i));
        if (marks > 0) {
          total += marks;
          break;
        }
      }
      // Do not descend: the branches have just been accounted for.
      return false;
    }

    if (name === "questionBlock" || name === "groupedQuestionBlock") {
      total += marksOf(node);
      return false;
    }

    return true;
  });

  return total;
}

export function parseSlotMeta(raw: unknown): Record<string, any> | null {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
