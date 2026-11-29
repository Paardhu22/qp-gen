#!/usr/bin/env node
// Importing another paper — run from frontend/:
//   node scripts/test-import-paper.mjs
//
// An imported paper must become the same boxes a generated one is made of —
// sections, question blocks with their pictures and options, OR groups — and
// every block must be valid in the real editor schema, or insertion fails.

import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const stub = path.join(mkdtempSync(path.join(tmpdir(), "import-")), "empty.mjs");
writeFileSync(stub, "export {};\n");
const jiti = createJiti(here, {
  interopDefault: true,
  jsx: true,
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  alias: { "@": root, "katex/dist/katex.min.css": stub },
});

const I = await jiti.import(path.join(root, "features/editor/import-paper.ts"));
const { getSchema } = await jiti.import("@tiptap/core");
const StarterKit = await jiti.import("@tiptap/starter-kit");
const { Table } = await jiti.import("@tiptap/extension-table");
const { TableRow } = await jiti.import("@tiptap/extension-table-row");
const { TableCell } = await jiti.import("@tiptap/extension-table-cell");
const { TableHeader } = await jiti.import("@tiptap/extension-table-header");
const nodes = await jiti.import(path.join(root, "features/editor/extensions/nodes.tsx"));
const math = await jiti.import(path.join(root, "features/editor/extensions/math-nodes.tsx"));
const { PaginatedDocument } = await jiti.import(path.join(root, "features/editor/extensions/document-node.ts"));
const { PageNode } = await jiti.import(path.join(root, "features/editor/extensions/page-node.tsx"));
const { FloatImage } = await jiti.import(path.join(root, "features/editor/extensions/float-image.tsx"));
const { PaperHeaderBlock } = await jiti.import(path.join(root, "features/editor/extensions/header-node.tsx"));

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) console.log(`PASS  ${label}`);
  else {
    failures += 1;
    console.error(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const schema = getSchema([
  PaginatedDocument, PageNode,
  StarterKit.configure({ document: false, heading: { levels: [1, 2, 3, 4, 5, 6] } }),
  Table, TableRow, TableHeader, TableCell,
  nodes.QuestionBlock, nodes.SectionBlock, nodes.InstructionBlock, nodes.QuestionGroupBlock, nodes.GroupedQuestionBlock,
  PaperHeaderBlock, math.MathBlock, math.InlineMath, FloatImage,
]);

/** The blocks inside one page, validated the way insertion would. */
function validate(blocks) {
  const doc = schema.nodeFromJSON({ type: "doc", content: [{ type: "page", attrs: { pageId: "p1" }, content: blocks }] });
  doc.check();
  return doc;
}

const figure = (n, extra = {}) => ({ url: `/media/user_images/u1/f${n}-original.png`, alt: `Figure ${n}`, page: 1, box: [0.1, 0.2, 0.5, 0.4], check: false, ...extra });
const q = (id, extra = {}) => ({
  id, number: id.slice(1), type: "SHORT_ANSWER", content: `Question ${id}`, options: [], marks: 2,
  marksGuessed: false, page: 1, figures: [], ...extra,
});

const paper = {
  source: "pages",
  paper: { title: "Sample", subject: "Mathematics", className: "X", duration: "3 hours", maxMarks: "80" },
  instructions: ["All questions are compulsory.", "Use of calculators is not allowed."],
  sections: [
    {
      title: "SECTION A", note: "Section A has 3 questions of 1 mark each.",
      entries: [
        { kind: "question", question: q("q1", { type: "MCQ", marks: 1, content: "If \\(x^2 = 4\\), x is", options: ["2", "\\(-2\\)", "\\(\\pm 2\\)", "0"] }) },
        { kind: "question", question: q("q2", { type: "MCQ", marks: 1, content: "In the figure, find the angle.", options: ["30°", "45°", "60°", "90°"], figures: [figure(1), figure(2)] }) },
        { kind: "directions", text: "Questions 3 is an assertion–reason question." },
        { kind: "question", question: q("q3", { type: "ASSERTION_REASON", marks: 1, content: "Assertion (A): …\nReason (R): …", options: ["a", "b", "c", "d"] }) },
      ],
    },
    {
      title: "SECTION B", note: "",
      entries: [
        { kind: "or", alternatives: [q("q4", { content: "Find the sum." }), q("q5", { content: "Find the term.", figures: [figure(3)] })] },
        { kind: "question", question: q("q6", { content: "| Class | 0-10 |\n|---|---|\n| f | 5 |" }) },
        { kind: "question", question: q("q7", { type: "CASE_STUDY", marks: 4, content: "A passage.\n\n(i) One\n\n(ii) Two" }) },
      ],
    },
    { title: "SECTION C", note: "", entries: [{ kind: "question", question: q("q8") }] },
  ],
  pages: [{ number: 1, image: "data:image/jpeg;base64,AA==", width: 100, height: 140 }],
  warnings: [],
  stats: { pages: 1, questions: 8, figures: 3, totalMarks: 11 },
};

const types = (list) => list.map((n) => n.type);

// ── Everything in ───────────────────────────────────────────────────────
{
  const blocks = I.importedPaperBlocks(paper, { includeInstructions: true, skipped: new Set(), subject: "Mathematics" });
  let valid = true;
  try { validate(blocks); } catch (e) { valid = false; console.error(e); }
  check("every block is valid in the editor schema", valid);
  check("the instructions come first, as the paper's own lines", blocks[0].type === "instructionBlock" && blocks[0].attrs.variant === "custom" && blocks[0].content[0].content.length === 2);
  const sections = blocks.filter((b) => b.type === "sectionBlock").map((b) => b.content[0].text);
  check("each section is a section block with its title", JSON.stringify(sections) === JSON.stringify(["SECTION A", "SECTION B", "SECTION C"]), sections.join());
  check("a section's note follows its heading", blocks[2].type === "paragraph" && blocks[2].content[0].text.startsWith("Section A has"));

  const mcq = blocks[3];
  check("an MCQ is the MCQ box with its options as a list", mcq.type === "questionBlock" && mcq.attrs.questionType === "MCQ" && mcq.content.at(-1).type === "orderedList" && mcq.content.at(-1).content.length === 4);
  check("maths becomes equation nodes", JSON.stringify(mcq).includes('"inlineMath"'));
  const pictured = blocks[4];
  const kinds = types(pictured.content);
  check("both pictures are in the question, before its options", kinds.filter((k) => k === "floatImage").length === 2 && kinds.lastIndexOf("floatImage") < kinds.indexOf("orderedList"), kinds.join());
  check("each picture keeps its description", pictured.content.filter((n) => n.type === "floatImage").map((n) => n.attrs.alt).join() === "Figure 1,Figure 2");
  check("directions stay in place as text", blocks[5].type === "paragraph" && blocks[5].content[0].text.startsWith("Questions 3"));
  check("an imported question has no blueprint slot, so no Replace", mcq.attrs.slotMeta === "");

  const group = blocks.find((b) => b.type === "questionGroupBlock");
  check("an OR pair is one OR group of two question boxes", group && group.content.length === 2 && group.content.every((b) => b.type === "questionBlock"));
  check("the picture stays with its version", group && types(group.content[1].content).includes("floatImage") && !types(group.content[0].content).includes("floatImage"));
  check("a table in a question is a table node", blocks.some((b) => b.type === "questionBlock" && types(b.content).includes("table")));
  const caseHead = blocks.findIndex((b) => b.attrs?.questionType === "CASE_STUDY");
  check("a case study is a head box and its parts as a run, so it can flow across pages", caseHead > 0 && blocks[caseHead + 1].type === "paragraph");
}

// ── Leaving things out ──────────────────────────────────────────────────
{
  const blocks = I.importedPaperBlocks(paper, { includeInstructions: false, skipped: new Set(["q4", "q8"]) });
  validate(blocks);
  check("the instructions can be left out", blocks[0].type === "sectionBlock");
  check("an OR pair with one version left out is a plain question", !blocks.some((b) => b.type === "questionGroupBlock") && blocks.some((b) => b.type === "questionBlock" && JSON.stringify(b).includes("Find the term.")));
  check("a section with every question left out leaves no heading", !blocks.some((b) => b.type === "sectionBlock" && b.content[0].text === "SECTION C"));
}

// ── The preview's bookkeeping ───────────────────────────────────────────
{
  const totals = I.importTotals(paper, new Set());
  check("an OR pair counts once, in questions and marks", totals.questions === 7 && totals.marks === 1 + 1 + 1 + 2 + 2 + 4 + 2, JSON.stringify(totals));
  check("pictures are counted across versions", totals.figures === 3);
  check("left-out questions are not counted", I.importTotals(paper, new Set(["q1", "q8"])).questions === 5);
  check("every question is listed, OR versions included", I.importedQuestions(paper).length === 8);

  const next = I.updateImportedQuestion(paper, "q2", (question) => I.setFigure(question, figure(9), 0));
  const changed = I.importedQuestions(next).find((x) => x.id === "q2");
  check("a re-cropped picture replaces the one it was cropped for", changed.figures[0].url.includes("f9") && changed.figures.length === 2);
  check("the rest of the paper is untouched", next.sections[1] === paper.sections[1] || JSON.stringify(next.sections[1]) === JSON.stringify(paper.sections[1]));
  check("the original preview state is not mutated", I.importedQuestions(paper).find((x) => x.id === "q2").figures[0].url.includes("f1"));
  const added = I.setFigure(q("qx"), figure(4), null);
  check("a new picture is added at the end", added.figures.length === 1);
  check("a picture can be removed", I.removeFigure(changed, 0).figures.map((f) => f.alt).join() === "Figure 2");
}

// ── A real import, when one is at hand ──────────────────────────────────
const sample = process.env.IMPORT_SAMPLE_JSON;
if (sample) {
  const real = JSON.parse(readFileSync(sample, "utf8"));
  const blocks = I.importedPaperBlocks(real, { includeInstructions: true, skipped: new Set() });
  let valid = true;
  try { validate(blocks); } catch (e) { valid = false; console.error(e); }
  check(`the sample import (${real.stats.questions} questions) is valid in the schema`, valid);
  const boxes = blocks.filter((b) => b.type === "questionBlock" || b.type === "questionGroupBlock").length;
  console.log(`      ${blocks.length} blocks, ${boxes} question boxes / OR groups`);
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll import checks passed.");
