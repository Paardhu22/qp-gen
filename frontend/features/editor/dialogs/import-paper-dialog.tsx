"use client";

/**
 * "Import paper" — bring another question paper into this one, in our boxes.
 *
 * The teacher picks a PDF, a Word file or photos of the pages. The backend reads
 * every page, finds each question's pictures on the page and crops them, and
 * returns the paper's sections and questions. Nothing goes into the paper until
 * the teacher has seen it here:
 *
 *  - every question, with its options and pictures, and what could not be
 *    settled (a missing question number, marks that were not printed);
 *  - any question can be left out;
 *  - any picture can be re-cropped, removed, or added from the page images —
 *    the AI finds most figures exactly, but a photo of a page is never perfect.
 *
 * Inserting appends the blocks at the end of the paper in one step, so a single
 * undo takes the whole import back out.
 */

import * as React from "react";
import { toast } from "sonner";
import { Crop, FileText, ImagePlus, Images, MousePointer2, Trash2, Upload, X } from "lucide-react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { uploadQuestionImage } from "@/lib/api/image-questions";
import {
  importPaper,
  type ImportedFigure,
  type ImportedPaper,
  type ImportedQuestion,
} from "@/lib/api/paper-import";
import { ImageEditor, type EditorTool } from "../image-editor";
import { cropRect, type ImageEdit } from "../image-edits";
import { loadImage, renderEditedBlob } from "../render-edits";
import { resolveFigureSrc } from "../extensions/float-image";
import {
  importTotals,
  importedPaperBlocks,
  removeFigure,
  setFigure,
  updateImportedQuestion,
} from "../import-paper";
import { MathText } from "./math-text";

const MAX_FILES = 20;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Photos are re-drawn no larger than this, which also bakes in a phone's rotation. */
const PHOTO_MAX_SIDE = 2400;
const ACCEPT =
  ".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/*";

type Kind = "pdf" | "docx" | "image";
interface Chosen {
  id: string;
  file: File;
  kind: Kind;
}

const TYPE_LABELS: Record<string, string> = {
  MCQ: "Multiple choice",
  ASSERTION_REASON: "Assertion–reason",
  TRUE_FALSE: "True / false",
  FILL_IN_THE_BLANK: "Fill in the blank",
  MATCH_THE_FOLLOWING: "Match the following",
  ONE_WORD: "One word",
  VERY_SHORT_ANSWER: "Very short answer",
  SHORT_ANSWER: "Short answer",
  LONG_ANSWER: "Long answer",
  NUMERICAL: "Numerical",
  CASE_STUDY: "Case-based",
  READING_COMP: "Passage",
};

function kindOf(file: File): Kind | null {
  const name = file.name.toLowerCase();
  if (file.type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".docx")) return "docx";
  if (file.type.startsWith("image/")) return "image";
  return null;
}

function megabytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MB`;
}

/**
 * A photo, redrawn as a JPEG. Drawing it through a canvas applies the phone's
 * rotation (which the server would not), converts WebP or GIF, and keeps a
 * 12-megapixel shot to a sensible size.
 */
async function preparePhoto(file: File): Promise<Blob> {
  const img = await loadImage(file);
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("encode"))), "image/jpeg", 0.9),
  );
}

interface CropTarget {
  questionId: string;
  number: string;
  /** Which picture is being re-cropped; null adds a new one. */
  index: number | null;
  alt: string;
  page: number;
  edits: ImageEdit[];
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The paper's subject, which decides how far "x1" is read as an index. */
  subject?: string;
  /** Receives the blocks to append; returns false when the editor was not ready. */
  onInsert: (blocks: any[], summary: { questions: number }) => boolean;
}

export function ImportPaperDialog({ open, onOpenChange, subject, onInsert }: Props) {
  const [files, setFiles] = React.useState<Chosen[]>([]);
  const [dragging, setDragging] = React.useState(false);
  const [reading, setReading] = React.useState(false);
  const [elapsed, setElapsed] = React.useState(0);
  const [paper, setPaper] = React.useState<ImportedPaper | null>(null);
  const [skipped, setSkipped] = React.useState<Set<string>>(() => new Set());
  const [includeInstructions, setIncludeInstructions] = React.useState(true);
  const [crop, setCrop] = React.useState<CropTarget | null>(null);
  const fileInput = React.useRef<HTMLInputElement>(null);
  // A reply that arrives after the dialog was closed or restarted is ignored.
  const request = React.useRef(0);

  const reset = React.useCallback(() => {
    request.current += 1;
    setFiles([]);
    setReading(false);
    setPaper(null);
    setSkipped(new Set());
    setIncludeInstructions(true);
    setCrop(null);
  }, []);

  React.useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  React.useEffect(() => {
    if (!reading) return;
    const started = Date.now();
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [reading]);

  const addFiles = (list: FileList | null | undefined) => {
    if (!list?.length) return;
    const next = [...files];
    for (const file of Array.from(list)) {
      const kind = kindOf(file);
      if (!kind) {
        toast.error(`“${file.name}” is not a PDF, a Word (.docx) file or a photo.`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast.error(`“${file.name}” is ${megabytes(file.size)}. Files up to 25 MB can be imported.`);
        continue;
      }
      next.push({ id: `${file.name}-${file.size}-${file.lastModified}-${Math.random()}`, file, kind });
    }
    if (next.some((f) => f.kind === "docx") && next.length > 1) {
      toast.error("Import a Word file on its own, not together with other files.");
      return;
    }
    if (next.length > MAX_FILES) {
      toast.error(`Up to ${MAX_FILES} files can be imported at once.`);
      return;
    }
    setFiles(next);
  };

  const read = async () => {
    if (!files.length || reading) return;
    const ticket = ++request.current;
    setReading(true);
    try {
      const prepared = await Promise.all(
        files.map(async ({ file, kind }) => {
          if (kind !== "image") return { blob: file as Blob, name: file.name };
          try {
            return { blob: await preparePhoto(file), name: file.name.replace(/\.[^.]+$/, "") + ".jpg" };
          } catch {
            throw new Error(`“${file.name}” could not be opened as a picture. Save it as a JPEG and try again.`);
          }
        }),
      );
      const result = await importPaper(prepared);
      if (ticket !== request.current) return;
      setPaper(result);
      setSkipped(new Set());
      setIncludeInstructions(result.instructions.length > 0);
    } catch (error) {
      if (ticket !== request.current) return;
      toast.error(error instanceof Error ? error.message : "The paper could not be read. Try again.");
    } finally {
      if (ticket === request.current) setReading(false);
    }
  };

  const toggleSkip = (id: string) =>
    setSkipped((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const changeQuestion = (id: string, change: (q: ImportedQuestion) => ImportedQuestion) =>
    setPaper((current) => (current ? updateImportedQuestion(current, id, change) : current));

  const startCrop = (question: ImportedQuestion, index: number | null) => {
    if (!paper?.pages.length) return;
    const figure = index === null ? null : question.figures[index];
    const page = figure?.page ?? question.page ?? 1;
    const box = figure?.box;
    setCrop({
      questionId: question.id,
      number: question.number,
      index,
      alt: figure?.alt ?? "",
      page: Math.min(Math.max(1, page), paper.pages.length),
      edits: box ? [{ op: "crop", x: box[0], y: box[1], w: box[2] - box[0], h: box[3] - box[1] }] : [],
    });
  };

  const totals = paper ? importTotals(paper, skipped) : null;

  const insert = () => {
    if (!paper || !totals?.questions) return;
    const blocks = importedPaperBlocks(paper, { includeInstructions, skipped, subject });
    if (onInsert(blocks, { questions: totals.questions })) onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{crop ? `Picture for question ${crop.number || ""}`.trim() : "Import a paper"}</DialogTitle>
          <DialogDescription>
            {crop
              ? "Drag on the page to mark the picture. Move or resize the box until it holds the whole figure and its labels."
              : paper
                ? "Check the questions and pictures below, then insert them. Each question becomes a box you can edit, and a single undo takes the import back out."
                : "Turn another paper — a PDF, a Word file or photos of its pages — into questions in this paper, pictures included."}
          </DialogDescription>
        </DialogHeader>

        {crop && paper ? (
          <CropView
            target={crop}
            paper={paper}
            onChange={setCrop}
            onCancel={() => setCrop(null)}
            onDone={(figure) => {
              changeQuestion(crop.questionId, (q) => setFigure(q, figure, crop.index));
              setCrop(null);
            }}
          />
        ) : paper && totals ? (
          <Review
            paper={paper}
            skipped={skipped}
            includeInstructions={includeInstructions}
            onIncludeInstructions={setIncludeInstructions}
            onToggleSkip={toggleSkip}
            onCrop={startCrop}
            onRemoveFigure={(question, index) => changeQuestion(question.id, (q) => removeFigure(q, index))}
          />
        ) : (
          <Pick
            files={files}
            dragging={dragging}
            reading={reading}
            elapsed={elapsed}
            onBrowse={() => fileInput.current?.click()}
            onDragging={setDragging}
            onDrop={addFiles}
            onRemove={(id) => setFiles((current) => current.filter((f) => f.id !== id))}
          />
        )}
        <input
          ref={fileInput}
          type="file"
          multiple
          accept={ACCEPT}
          className="sr-only"
          aria-label="Choose the paper to import"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {crop ? null : (
          <DialogFooter className="gap-2 sm:gap-2">
            {paper && totals ? (
              <>
                <span className="mr-auto self-center text-xs text-muted-foreground">
                  {totals.questions} question{totals.questions === 1 ? "" : "s"} · {totals.figures} picture
                  {totals.figures === 1 ? "" : "s"} · {totals.marks} mark{totals.marks === 1 ? "" : "s"}
                </span>
                <Button type="button" variant="outline" onClick={reset}>
                  Start over
                </Button>
                <Button type="button" onClick={insert} disabled={!totals.questions}>
                  Insert {totals.questions} question{totals.questions === 1 ? "" : "s"}
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button type="button" onClick={read} disabled={!files.length || reading}>
                  {reading ? <Spinner /> : null}
                  {reading ? "Reading the paper…" : "Read the paper"}
                </Button>
              </>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Choosing the files ──────────────────────────────────────────────────

function Pick({
  files,
  dragging,
  reading,
  elapsed,
  onBrowse,
  onDragging,
  onDrop,
  onRemove,
}: {
  files: Chosen[];
  dragging: boolean;
  reading: boolean;
  elapsed: number;
  onBrowse: () => void;
  onDragging: (dragging: boolean) => void;
  onDrop: (files: FileList | null) => void;
  onRemove: (id: string) => void;
}) {
  if (reading) {
    const photos = files.filter((f) => f.kind === "image").length;
    return (
      <div className="flex flex-col items-center gap-3 rounded-lg border bg-muted/30 px-6 py-12 text-center text-sm" role="status">
        <Spinner size="page" />
        <p className="font-medium">Reading the paper{elapsed ? ` · ${elapsed}s` : ""}</p>
        <p className="max-w-md text-xs text-muted-foreground">
          Every page is read and its pictures are cut out. Pages are read a few at a time, so most papers take
          under a minute{photos ? "; photos take a little longer than PDFs" : ""}.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={onBrowse}
        onDragOver={(e) => {
          e.preventDefault();
          onDragging(true);
        }}
        onDragLeave={() => onDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          onDragging(false);
          onDrop(e.dataTransfer.files);
        }}
        className={cn(
          "flex w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center text-sm text-muted-foreground transition-colors hover:border-primary/60 hover:bg-accent/40",
          dragging && "border-primary bg-accent/40",
        )}
      >
        <Upload className="size-6" aria-hidden />
        <span className="font-medium text-foreground">Choose the paper, or drop it here</span>
        <span className="text-xs">A PDF, a Word file (.docx), or photos of the pages · up to 20 pages</span>
      </button>

      {files.length ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {files.length > 1 ? "Pages are read in this order." : "Ready to read."}
          </p>
          <ol className="divide-y rounded-md border">
            {files.map((chosen, index) => (
              <li key={chosen.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="w-5 text-right text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                {chosen.kind === "image" ? (
                  <Images className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{chosen.file.name}</span>
                <span className="text-xs text-muted-foreground">{megabytes(chosen.file.size)}</span>
                <button
                  type="button"
                  onClick={() => onRemove(chosen.id)}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label={`Remove ${chosen.file.name}`}
                >
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ol>
          {files.every((f) => f.kind === "image") ? (
            <Button type="button" variant="ghost" size="sm" onClick={onBrowse}>
              <ImagePlus className="size-3.5" /> Add more pages
            </Button>
          ) : null}
        </div>
      ) : (
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
          <li>Questions, options, marks, sections and OR choices become boxes in this paper.</li>
          <li>Diagrams, graphs and pictures are cut out of the page and placed in their questions.</li>
          <li>For photos: one page per photo, taken straight on, in good light.</li>
        </ul>
      )}
    </div>
  );
}

// ── Checking what was read ──────────────────────────────────────────────

function Review({
  paper,
  skipped,
  includeInstructions,
  onIncludeInstructions,
  onToggleSkip,
  onCrop,
  onRemoveFigure,
}: {
  paper: ImportedPaper;
  skipped: ReadonlySet<string>;
  includeInstructions: boolean;
  onIncludeInstructions: (include: boolean) => void;
  onToggleSkip: (id: string) => void;
  onCrop: (question: ImportedQuestion, index: number | null) => void;
  onRemoveFigure: (question: ImportedQuestion, index: number) => void;
}) {
  const details = [
    paper.paper.subject,
    paper.paper.className && `Class ${paper.paper.className.replace(/^class\s*/i, "")}`,
    paper.paper.duration,
    paper.paper.maxMarks && `${paper.paper.maxMarks} marks`,
  ].filter(Boolean);
  const canCrop = paper.pages.length > 0;

  return (
    <div className="space-y-4 text-sm">
      <section className="rounded-lg border bg-muted/40 p-3" aria-label="What was read">
        <p className="font-medium">{paper.paper.title || "Imported paper"}</p>
        {details.length ? <p className="text-xs text-muted-foreground">{details.join(" · ")}</p> : null}
        <p className="mt-1 text-xs text-muted-foreground">
          Read from {paper.stats.pages ? `${paper.stats.pages} page${paper.stats.pages === 1 ? "" : "s"}` : "a Word file"}.
          Your paper keeps its own header; these details are shown for checking only.
        </p>
        {paper.warnings.length ? (
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-amber-700 dark:text-amber-400">
            {paper.warnings.map((warning, i) => (
              <li key={i}>{warning}</li>
            ))}
          </ul>
        ) : null}
      </section>

      {paper.instructions.length ? (
        <label className="flex items-start gap-2 rounded-md border px-3 py-2">
          <input
            type="checkbox"
            className="mt-0.5 accent-primary"
            checked={includeInstructions}
            onChange={(e) => onIncludeInstructions(e.target.checked)}
          />
          <span className="min-w-0">
            <span className="font-medium">Include the general instructions</span>
            <span className="line-clamp-2 text-xs text-muted-foreground">
              {paper.instructions.length} line{paper.instructions.length === 1 ? "" : "s"}:{" "}
              <MathText text={paper.instructions.join(" · ")} />
            </span>
          </span>
        </label>
      ) : null}

      {paper.sections.map((section, s) => (
        <section key={s} className="space-y-2" aria-label={section.title || "Questions"}>
          {section.title || section.note ? (
            <div className="border-b pb-1">
              {section.title ? <h3 className="text-xs font-semibold uppercase tracking-wide">{section.title}</h3> : null}
              {section.note ? <p className="text-xs text-muted-foreground">{section.note}</p> : null}
            </div>
          ) : null}
          {section.entries.map((entry, e) => {
            if (entry.kind === "directions") {
              return (
                <p key={e} className="whitespace-pre-line rounded-md bg-muted/40 px-3 py-2 text-xs italic text-muted-foreground">
                  <MathText text={entry.text} />
                </p>
              );
            }
            const versions = entry.kind === "question" ? [entry.question] : entry.alternatives;
            return (
              <div key={e} className={cn(versions.length > 1 && "space-y-1 rounded-lg border border-dashed p-2")}>
                {versions.map((question, v) => (
                  <React.Fragment key={question.id}>
                    {v > 0 ? <p className="text-center text-xs font-semibold text-muted-foreground">OR</p> : null}
                    <QuestionCard
                      question={question}
                      skipped={skipped.has(question.id)}
                      canCrop={canCrop}
                      onToggleSkip={() => onToggleSkip(question.id)}
                      onCrop={(index) => onCrop(question, index)}
                      onRemoveFigure={(index) => onRemoveFigure(question, index)}
                    />
                  </React.Fragment>
                ))}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

function QuestionCard({
  question,
  skipped,
  canCrop,
  onToggleSkip,
  onCrop,
  onRemoveFigure,
}: {
  question: ImportedQuestion;
  skipped: boolean;
  canCrop: boolean;
  onToggleSkip: () => void;
  onCrop: (index: number | null) => void;
  onRemoveFigure: (index: number) => void;
}) {
  const letters = "ABCDEFGH";
  return (
    <article className={cn("rounded-md border bg-background p-3", skipped && "opacity-50")}>
      <header className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="rounded bg-primary/10 px-1.5 py-0.5 font-semibold text-primary">
          {question.number ? `Q${question.number}` : "Q"}
        </span>
        <span className="text-muted-foreground">{TYPE_LABELS[question.type] ?? question.type}</span>
        <span className="text-muted-foreground">
          · {question.marks} mark{question.marks === 1 ? "" : "s"}
        </span>
        {question.marksGuessed ? (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-400">
            check marks
          </span>
        ) : null}
        <button
          type="button"
          onClick={onToggleSkip}
          className="ml-auto rounded px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {skipped ? "Include" : "Leave out"}
        </button>
      </header>
      {skipped ? null : (
        <>
          <div className="max-h-48 overflow-y-auto whitespace-pre-line leading-relaxed">
            <MathText text={question.content} />
          </div>
          {question.options.length ? (
            <ol className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {question.options.map((option, i) => (
                <li key={i} className="flex gap-2">
                  <span className="font-semibold">({letters[i] ?? i + 1})</span>
                  <span>
                    <MathText text={option} />
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
          {question.figures.length || canCrop ? (
            <div className={cn("flex flex-wrap items-end gap-3", question.figures.length ? "mt-3" : "mt-1")}>
              {question.figures.map((figure, i) => (
                <figure key={`${figure.url}-${i}`} className="space-y-1">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={resolveFigureSrc(figure.url)}
                    alt={figure.alt || `Picture ${i + 1} of the question`}
                    className={cn(
                      "h-28 max-w-56 rounded border bg-white object-contain",
                      figure.check && "border-amber-500",
                    )}
                  />
                  <figcaption className="flex items-center gap-2 text-xs">
                    {figure.check ? <span className="text-amber-700 dark:text-amber-400">check crop</span> : null}
                    {canCrop && figure.page ? (
                      <button type="button" className="underline" onClick={() => onCrop(i)}>
                        Adjust
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => onRemoveFigure(i)}
                      aria-label={`Remove picture ${i + 1}`}
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </figcaption>
                </figure>
              ))}
              {canCrop ? (
                <button
                  type="button"
                  onClick={() => onCrop(null)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Crop className="size-3" aria-hidden />
                  {question.figures.length ? "Add another picture" : "Add a picture from the page"}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}

// ── Re-cropping a picture from its page ─────────────────────────────────

function CropView({
  target,
  paper,
  onChange,
  onCancel,
  onDone,
}: {
  target: CropTarget;
  paper: ImportedPaper;
  onChange: (target: CropTarget) => void;
  onCancel: () => void;
  onDone: (figure: ImportedFigure) => void;
}) {
  const [tool, setTool] = React.useState<EditorTool>(target.edits.length ? "select" : "crop");
  const [selected, setSelected] = React.useState(target.edits.length ? 0 : -1);
  const [saving, setSaving] = React.useState(false);
  const page = paper.pages[target.page - 1];
  const rect = cropRect(target.edits);

  const save = async () => {
    if (!rect || !page) return;
    setSaving(true);
    try {
      const img = await loadImage(page.image);
      const blob = await renderEditedBlob(img, [{ op: "crop", ...rect }]);
      const stored = await uploadQuestionImage({ image: blob, description: target.alt });
      onDone({
        url: stored.url,
        alt: target.alt,
        page: target.page,
        box: [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h],
        check: false,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The picture could not be saved. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {paper.pages.length > 1 ? (
          <div className="flex flex-wrap gap-1" role="group" aria-label="Page">
            {paper.pages.map((p) => (
              <button
                key={p.number}
                type="button"
                onClick={() => {
                  onChange({ ...target, page: p.number, edits: [] });
                  setTool("crop");
                  setSelected(-1);
                }}
                className={cn(
                  "rounded border px-2 py-0.5 text-xs",
                  p.number === target.page ? "border-primary bg-primary/10 text-primary" : "hover:bg-accent",
                )}
              >
                Page {p.number}
              </button>
            ))}
          </div>
        ) : null}
        <div className="ml-auto flex gap-1" role="group" aria-label="Tool">
          <Button type="button" size="sm" variant={tool === "crop" ? "default" : "outline"} onClick={() => setTool("crop")}>
            <Crop className="size-3.5" /> Draw
          </Button>
          <Button
            type="button"
            size="sm"
            variant={tool === "select" ? "default" : "outline"}
            onClick={() => setTool("select")}
            disabled={!target.edits.length}
          >
            <MousePointer2 className="size-3.5" /> Move / resize
          </Button>
        </div>
      </div>
      {page ? (
        <div className="max-h-[62vh] overflow-y-auto rounded-md border bg-muted/30 p-2">
          <ImageEditor
            src={page.image}
            edits={target.edits}
            onChange={(edits) => {
              // Only a crop means anything here; the newest one wins.
              const crops = edits.filter((edit) => edit.op === "crop");
              onChange({ ...target, edits: crops.slice(-1) });
              if (crops.length) {
                setSelected(0);
                setTool("select");
              }
            }}
            tool={tool}
            onToolChange={setTool}
            selected={selected}
            onSelect={setSelected}
            className="mx-auto max-w-2xl"
          />
        </div>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
          Back
        </Button>
        <Button type="button" onClick={save} disabled={!rect || saving}>
          {saving ? <Spinner /> : null}
          {saving ? "Saving…" : "Use this picture"}
        </Button>
      </div>
    </div>
  );
}
