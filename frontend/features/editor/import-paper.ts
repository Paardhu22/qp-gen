/**
 * An imported paper as editor blocks — the same boxes a generated paper is made of.
 *
 * The backend reads another paper (a PDF, photos, a Word file) into sections and
 * questions; this turns that into nodes, through the same `buildQuestionBlocks`
 * every generated question goes through, so an imported MCQ is the MCQ box, its
 * options the options list, its pictures `floatImage`s, and an OR pair the
 * `questionGroupBlock` the toolbar's "OR Group" inserts. The editor's own passes
 * then number the questions and total the sections, exactly as for a generated
 * paper — the printed numbers of the original are not carried over.
 *
 * Pure: no editor, no React. `scripts/test-import-paper.mjs` checks the output
 * against the real schema.
 */

import type {
  ImportedEntry,
  ImportedFigure,
  ImportedPaper,
  ImportedQuestion,
} from "@/lib/api/paper-import";
import {
  buildInlineRun,
  buildQuestionBlock,
  buildQuestionBlocks,
  buildQuestionContentNodes,
  type InsertableQuestion,
} from "./question-nodes";

export interface ImportChoices {
  /** Put the paper's general instructions in as an instructions block. */
  includeInstructions: boolean;
  /** Questions the teacher chose to leave out, by id. */
  skipped: ReadonlySet<string>;
  /** The paper's subject, which decides how far "x1" is read as an index. */
  subject?: string;
}

const QUESTION_NODES = new Set(["questionBlock", "groupedQuestionBlock", "questionGroupBlock"]);

function insertable(question: ImportedQuestion, subject?: string): InsertableQuestion {
  const [first, ...rest] = question.figures;
  return {
    content: question.content,
    type: question.type,
    options: question.options,
    marks: question.marks,
    image_url: first?.url,
    image_alt: first?.alt,
    images: rest.map((figure) => ({ url: figure.url, alt: figure.alt })),
    // No slotIndex: an imported question has no blueprint slot, so it is not
    // offered "Replace", just as a hand-written one is not.
    metadata: { subject: subject ?? "", sourceType: "import" },
  };
}

function entryBlocks(entry: ImportedEntry, choices: ImportChoices): any[] {
  if (entry.kind === "directions") {
    return entry.text.trim() ? buildQuestionContentNodes(entry.text, choices.subject) : [];
  }
  if (entry.kind === "question") {
    return choices.skipped.has(entry.question.id)
      ? []
      : buildQuestionBlocks(insertable(entry.question, choices.subject));
  }
  const kept = entry.alternatives.filter((question) => !choices.skipped.has(question.id));
  if (kept.length === 0) return [];
  if (kept.length === 1) return buildQuestionBlocks(insertable(kept[0], choices.subject));
  // Each branch is one block: a group holds questions, not a composite's run.
  return [
    {
      type: "questionGroupBlock",
      attrs: { label: "Answer any ONE of the following:" },
      content: kept.map((question) => buildQuestionBlock(insertable(question, choices.subject))),
    },
  ];
}

/** Every block the imported paper becomes, in order, ready to insert. */
export function importedPaperBlocks(paper: ImportedPaper, choices: ImportChoices): any[] {
  const blocks: any[] = [];
  const instructions = paper.instructions.map((line) => line.trim()).filter(Boolean);
  if (choices.includeInstructions && instructions.length > 0) {
    // "custom": the lines are the paper's own text, not counted from sections.
    blocks.push({
      type: "instructionBlock",
      attrs: { variant: "custom", summaryItems: [] },
      content: [
        {
          type: "orderedList",
          content: instructions.map((line) => ({
            type: "listItem",
            content: [{ type: "paragraph", content: buildInlineRun(line) }],
          })),
        },
      ],
    });
  }

  for (const section of paper.sections) {
    const body = section.entries.flatMap((entry) => entryBlocks(entry, choices));
    // A section whose every question was left out leaves no empty heading behind.
    if (!body.some((block) => QUESTION_NODES.has(block.type))) continue;
    const title = section.title.trim();
    if (title) blocks.push({ type: "sectionBlock", content: [{ type: "text", text: title }] });
    const note = section.note.trim();
    if (note) blocks.push({ type: "paragraph", content: buildInlineRun(note) });
    blocks.push(...body);
  }
  return blocks;
}

// ── Reading and changing the preview ────────────────────────────────────

/** Every question in the paper, OR versions included, in order. */
export function importedQuestions(paper: ImportedPaper): ImportedQuestion[] {
  return paper.sections.flatMap((section) =>
    section.entries.flatMap((entry) =>
      entry.kind === "question" ? [entry.question] : entry.kind === "or" ? entry.alternatives : [],
    ),
  );
}

/** What will go in: questions (an OR pair is one), pictures, and marks. */
export function importTotals(paper: ImportedPaper, skipped: ReadonlySet<string>) {
  let questions = 0;
  let figures = 0;
  let marks = 0;
  for (const section of paper.sections) {
    for (const entry of section.entries) {
      if (entry.kind === "directions") continue;
      const kept = (entry.kind === "question" ? [entry.question] : entry.alternatives).filter(
        (question) => !skipped.has(question.id),
      );
      if (kept.length === 0) continue;
      questions += 1;
      // The student answers one version, so the group is worth one of them.
      marks += Math.max(...kept.map((question) => question.marks || 0));
      figures += kept.reduce((sum, question) => sum + question.figures.length, 0);
    }
  }
  return { questions, figures, marks };
}

/** The paper with one question changed; everything else is shared, not copied. */
export function updateImportedQuestion(
  paper: ImportedPaper,
  id: string,
  change: (question: ImportedQuestion) => ImportedQuestion,
): ImportedPaper {
  const apply = (question: ImportedQuestion) => (question.id === id ? change(question) : question);
  return {
    ...paper,
    sections: paper.sections.map((section) => ({
      ...section,
      entries: section.entries.map((entry): ImportedEntry => {
        if (entry.kind === "question") return { ...entry, question: apply(entry.question) };
        if (entry.kind === "or") return { ...entry, alternatives: entry.alternatives.map(apply) };
        return entry;
      }),
    })),
  };
}

/** Put `figure` at `index` in a question's pictures, or add it at the end. */
export function setFigure(
  question: ImportedQuestion,
  figure: ImportedFigure,
  index: number | null,
): ImportedQuestion {
  const figures = [...question.figures];
  if (index === null || index < 0 || index >= figures.length) figures.push(figure);
  else figures[index] = figure;
  return { ...question, figures };
}

export function removeFigure(question: ImportedQuestion, index: number): ImportedQuestion {
  return { ...question, figures: question.figures.filter((_, i) => i !== index) };
}
