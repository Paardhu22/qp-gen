/** Another paper — a PDF, photos of its pages, a Word file — read into questions for the editor. */
"use client";

import { fetchForm } from "@/lib/api/http";

/** A picture of a question, already cropped and stored. */
export interface ImportedFigure {
  url: string;
  alt: string;
  /** The page it was cropped from, and where (fractions, x0 y0 x1 y1); null for Word. */
  page: number | null;
  box: [number, number, number, number] | null;
  /** The crop is the model's guess, not snapped to the drawing: worth a look. */
  check: boolean;
}

export interface ImportedQuestion {
  id: string;
  number: string;
  type: string;
  content: string;
  options: string[];
  marks: number;
  /** Marks were not printed; this is a stand-in. */
  marksGuessed: boolean;
  page: number;
  figures: ImportedFigure[];
}

export type ImportedEntry =
  | { kind: "question"; question: ImportedQuestion }
  | { kind: "or"; alternatives: ImportedQuestion[] }
  | { kind: "directions"; text: string };

export interface ImportedSection {
  title: string;
  note: string;
  entries: ImportedEntry[];
}

/** A page as a picture, for re-cropping a figure. */
export interface ImportedPage {
  number: number;
  image: string;
  width: number;
  height: number;
}

export interface ImportedPaper {
  source: "pages" | "docx";
  paper: { title?: string; subject?: string; className?: string; duration?: string; maxMarks?: string };
  instructions: string[];
  sections: ImportedSection[];
  pages: ImportedPage[];
  warnings: string[];
  stats: { pages: number; questions: number; figures: number; totalMarks: number };
}

/** Read the files, in page order. Slow: each page is read by a vision model. */
export function importPaper(files: { blob: Blob; name: string }[]): Promise<ImportedPaper> {
  const form = new FormData();
  for (const file of files) form.append("files", file.blob, file.name);
  return fetchForm<ImportedPaper>("/api/generation/import-paper", form);
}
