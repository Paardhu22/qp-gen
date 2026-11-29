"""Import an existing paper: read it, find its pictures, hand it to the editor.

The flow, for a PDF or photos:

1. ``documents.open_pages`` renders every page and analyses its ink.
2. Each page is read by the model, several at once (``reader``).
3. Each figure the model reports is located on its page (``figures``), so the
   crop is the drawing itself and not the model's approximate box.
4. The pages are joined into one paper (``assemble``).
5. Every figure is cropped from the page at print resolution and stored the
   way a teacher's own pictures are (``image_question.store_images``), so the
   paper refers to it by a stable ``/media/…`` URL.

A Word file skips 1, 3 and the cropping: it is read as text, and its pictures
are stored exactly as embedded.

Nothing is inserted here. The result goes to the editor's import dialog, where
the teacher sees every question and picture — and can re-crop a picture from
the page images sent along — before anything enters the paper.
"""

from __future__ import annotations

import base64
import logging
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from django.conf import settings

from services.generation.image_question import ImageQuestionError, store_images
from services.llm.openai_client import _record_usage
from services.papers.importing import reader
from services.papers.importing.assemble import AssembledPaper, Directions, OrGroup, Question, assemble
from services.papers.importing.documents import (
    PagedSource,
    SourcePage,
    classify_uploads,
    open_pages,
    read_docx,
)
from services.papers.importing.errors import PaperImportError, PaperImportProviderError
from services.papers.importing.figures import locate_figures

logger = logging.getLogger("[PAPER_IMPORT]")

USAGE_OPERATION = "paper_import"


def _concurrency() -> int:
    try:
        return max(1, int(getattr(settings, "PAPER_IMPORT_CONCURRENCY", 4)))
    except (TypeError, ValueError):
        return 4


def _read_all(
    jobs: Sequence[Tuple[int, Callable[[], List[Dict[str, Any]]]]],
    *,
    user,
) -> Tuple[List[reader.PageReading], List[int]]:
    """Run every page's model call, a few at a time; returns readings and failed pages.

    One unreadable page does not sink the paper: it is reported, and the rest
    is imported. Usage is recorded here, on the request's own thread.
    """

    def run(job: Tuple[int, Callable[[], List[Dict[str, Any]]]]):
        number, build = job
        try:
            return number, reader.complete(build()), None
        except PaperImportProviderError as exc:
            return number, None, exc

    readings: List[reader.PageReading] = []
    failed: List[int] = []
    with ThreadPoolExecutor(max_workers=min(_concurrency(), max(1, len(jobs)))) as pool:
        for number, result, error in pool.map(run, jobs):
            if result is None:
                logger.warning("Page %s of an import could not be read: %s", number, error)
                failed.append(number)
                continue
            _record_usage(user, USAGE_OPERATION, result["model"], result["usage"])
            readings.append(reader.normalize_reading(result["reply"], number))
    if not readings:
        raise PaperImportProviderError("The paper could not be read right now. Try again in a moment.")
    return readings, failed


def _locate(reading: reader.PageReading, page: SourcePage) -> None:
    """Swap the model's figure boxes on a page for where the figures really are."""
    refs = [
        figure
        for item in reading.items
        if isinstance(item, reader.ReadQuestion)
        for figure in item.figures
        if figure.box is not None
    ]
    if not refs:
        return
    located = locate_figures([f.box for f in refs], page.ink, known=page.known_figures)
    for figure, found in zip(refs, located):
        figure.box = found.box
        figure.how = found.how
        figure.page = page.number


def _count(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


def _data_url(image: bytes) -> str:
    kind = "jpeg" if image[:2] == b"\xff\xd8" else "png"
    return f"data:image/{kind};base64,{base64.b64encode(image).decode('ascii')}"


# ── Wire format ─────────────────────────────────────────────────────────


def _question_wire(question: Question, index: int, figures: List[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "id": f"q{index}",
        "number": question.number,
        "type": question.type,
        "content": question.text,
        "options": list(question.options),
        "marks": question.marks or 1,
        "marksGuessed": question.marks_guessed,
        "page": question.page,
        "figures": figures,
    }


def _to_wire(
    paper: AssembledPaper,
    *,
    figure_for: Callable[[reader.FigureRef], Optional[Dict[str, Any]]],
    pages: List[Dict[str, Any]],
    warnings: List[str],
    source: str,
) -> Dict[str, Any]:
    counter = 0
    figure_count = 0

    def wire(question: Question) -> Dict[str, Any]:
        nonlocal counter, figure_count
        counter += 1
        figures = [f for f in (figure_for(ref) for ref in question.figures) if f]
        figure_count += len(figures)
        return _question_wire(question, counter, figures)

    sections = []
    for section in paper.sections:
        entries = []
        for entry in section.entries:
            if isinstance(entry, Directions):
                entries.append({"kind": "directions", "text": entry.text})
            elif isinstance(entry, OrGroup):
                entries.append({"kind": "or", "alternatives": [wire(q) for q in entry.alternatives]})
            else:
                entries.append({"kind": "question", "question": wire(entry)})
        sections.append({"title": section.title, "note": section.note, "entries": entries})

    return {
        "source": source,
        "paper": paper.paper,
        "instructions": paper.instructions,
        "sections": sections,
        "pages": pages,
        "warnings": [*paper.warnings, *warnings],
        "stats": {
            "pages": len(pages),
            "questions": counter,
            "figures": figure_count,
            "totalMarks": paper.total_marks(),
        },
    }


# ── PDFs and photos ─────────────────────────────────────────────────────


def _import_pages(user, files: Sequence[Tuple[str, bytes]]) -> Dict[str, Any]:
    source: PagedSource = open_pages(files)
    try:
        total = len(source.pages)
        jobs = [
            (
                page.number,
                (lambda page=page: reader.page_messages(
                    image=page.image, text_layer=page.text, page=page.number, pages=total
                )),
            )
            for page in source.pages
        ]
        readings, failed = _read_all(jobs, user=user)
        for reading in readings:
            _locate(reading, source.pages[reading.page - 1])
        paper = assemble(readings)

        warnings: List[str] = []
        if failed:
            listed = ", ".join(str(n) for n in failed)
            warnings.append(
                f"Page {listed} could not be read, so its questions are missing. Try again, "
                "or import that page on its own."
                if len(failed) == 1
                else f"Pages {listed} could not be read, so their questions are missing. Try again, "
                "or import those pages on their own."
            )

        stored: Dict[Tuple[int, Tuple[float, ...]], Optional[Dict[str, Any]]] = {}
        unsure = 0
        lost = 0

        def figure_for(ref: reader.FigureRef) -> Optional[Dict[str, Any]]:
            nonlocal unsure, lost
            if ref.box is None or ref.page is None:
                return None
            key = (ref.page, tuple(round(v, 4) for v in ref.box))
            if key not in stored:
                crop = source.crop(ref.page, ref.box)
                url = None
                if crop:
                    try:
                        url = store_images(user, image=crop)["url"]
                    except ImageQuestionError as exc:
                        logger.warning("An imported figure could not be stored: %s", exc)
                if url is None:
                    lost += 1
                    stored[key] = None
                else:
                    stored[key] = {
                        "url": url,
                        "alt": ref.description,
                        "page": ref.page,
                        "box": [round(v, 4) for v in ref.box],
                        "check": ref.how == "model",
                    }
                    unsure += ref.how == "model"
            return stored[key]

        pages = [
            {
                "number": page.number,
                "image": _data_url(page.image),
                "width": page.image_width,
                "height": page.image_height,
            }
            for page in source.pages
        ]
        result = _to_wire(paper, figure_for=figure_for, pages=pages, warnings=warnings, source="pages")
        if unsure:
            result["warnings"].append(
                f"{_count(unsure, 'picture', 'pictures')} could not be matched to the page exactly — "
                "check the crops marked “check” below."
            )
        if lost:
            result["warnings"].append(f"{_count(lost, 'picture', 'pictures')} could not be saved and left out.")
        return result
    finally:
        source.close()


# ── Word ────────────────────────────────────────────────────────────────


def _import_docx(user, raw: bytes) -> Dict[str, Any]:
    source = read_docx(raw)
    total = len(source.chunks)
    jobs = [
        (index + 1, (lambda index=index, chunk=chunk: reader.text_messages(text=chunk, part=index + 1, parts=total)))
        for index, chunk in enumerate(source.chunks)
    ]
    readings, failed = _read_all(jobs, user=user)
    paper = assemble(readings)

    warnings = list(source.warnings)
    if failed:
        warnings.append("Part of the Word file could not be read, so some questions may be missing. Try again.")

    stored: Dict[int, Optional[Dict[str, Any]]] = {}

    def figure_for(ref: reader.FigureRef) -> Optional[Dict[str, Any]]:
        if ref.ref is None or ref.ref not in source.figures:
            return None
        if ref.ref not in stored:
            try:
                url = store_images(user, image=source.figures[ref.ref])["url"]
                stored[ref.ref] = {"url": url, "alt": ref.description, "page": None, "box": None, "check": False}
            except ImageQuestionError as exc:
                logger.warning("A figure from a Word import could not be stored: %s", exc)
                stored[ref.ref] = None
        return stored[ref.ref]

    result = _to_wire(paper, figure_for=figure_for, pages=[], warnings=warnings, source="docx")
    placed = {n for n, v in stored.items() if v}
    unplaced = len(set(source.figures) - placed)
    if unplaced:
        result["warnings"].append(
            f"{_count(unplaced, 'picture', 'pictures')} in the Word file could not be placed in a question. "
            "Add them with the editor's picture button."
        )
    return result


def import_paper(*, user, files: Sequence[Tuple[str, bytes]]) -> Dict[str, Any]:
    """Read an uploaded paper into sections and questions for the editor.

    ``files`` is ``[(name, bytes), …]``: one or more PDFs and photos (pages in
    the order given), or a single Word file. Raises ``PaperImportError`` for an
    upload the teacher must change and ``PaperImportProviderError`` when the
    model failed and a retry may work.
    """
    kind = classify_uploads(files)
    result = _import_docx(user, files[0][1]) if kind == "docx" else _import_pages(user, files)
    if not result["stats"]["questions"]:
        raise PaperImportError(
            "No questions were found. Check that the file is a question paper, "
            "and that photos are sharp and show whole pages."
        )
    return result


__all__ = ["import_paper", "PaperImportError", "PaperImportProviderError"]
