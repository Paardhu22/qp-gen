"""Turning an uploaded paper into pages a model can read.

Three kinds of upload arrive, and become two kinds of source:

* **PDFs and photos** become one PDF in PyMuPDF, a page per page: a photo is
  wrapped as a single-page PDF, so cropping a figure out of a phone picture and
  out of a digital paper is the same call. Each page carries a picture for the
  model (and for the teacher to re-crop from), its text layer when it has one,
  and its ink analysed for figures.
* **Word files** have no pages to look at. They are read as text in document
  order — paragraphs, tables, equations — with ``[FIGURE n]`` where each
  embedded picture sits, and the pictures themselves are kept as they are.
  Nothing has to be cropped: Word already holds every figure as its own image.

Uploads are identified by their bytes, never by their names, the same rule
``image_question`` follows for single pictures.
"""

from __future__ import annotations

import io
import logging
import zipfile
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

from services.generation.image_question import sniff_type
from services.papers.importing.errors import PaperImportError
from services.papers.importing.figures import Box, PageInk, analyse_ink, area
from services.sources.pdf import _import_pymupdf

logger = logging.getLogger("[PAPER_IMPORT]")


MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 60 * 1024 * 1024
MAX_FILES = 20
MAX_PAGES = 20
#: The picture of a page the model reads and the teacher re-crops from.
PAGE_IMAGE_PX = 1600
#: The render the ink is analysed on. Coarser than the model's: the detector
#: needs lines and shapes, not letters.
ANALYSIS_PX = 1100
#: Crops of a PDF page are drawn at 180 dpi (2.5 × the PDF's 72 units).
PDF_CROP_ZOOM = 2.5
#: No crop is wider or taller than this, in pixels.
CROP_MAX_PX = 1800
#: Word documents are read in pieces of about this many characters, each its
#: own model call, so a long paper is read in parallel like a PDF's pages.
DOCX_CHUNK_CHARS = 6000


# ── What came in ────────────────────────────────────────────────────────


def sniff_upload(raw: bytes) -> str:
    """``"pdf"``, ``"docx"``, ``"image/png"``, ``"image/jpeg"`` or ``""``."""
    if raw[:5] == b"%PDF-":
        return "pdf"
    if raw[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                if "word/document.xml" in archive.namelist():
                    return "docx"
        except zipfile.BadZipFile:
            return ""
        return ""
    kind = sniff_type(raw)
    return kind if kind in ("image/png", "image/jpeg") else ""


def classify_uploads(files: Sequence[Tuple[str, bytes]]) -> str:
    """``"pages"`` (PDFs and photos) or ``"docx"``; raises with a reason otherwise."""
    if not files:
        raise PaperImportError("Choose the paper to import: a PDF, a Word file or photos of its pages.")
    if len(files) > MAX_FILES:
        raise PaperImportError(f"Up to {MAX_FILES} files can be imported at once.")
    total = 0
    kinds = []
    for name, raw in files:
        if not raw:
            raise PaperImportError(f"“{name}” is empty.")
        if len(raw) > MAX_FILE_BYTES:
            raise PaperImportError(
                f"“{name}” is {len(raw) / (1024 * 1024):.1f} MB. Files up to "
                f"{MAX_FILE_BYTES // (1024 * 1024)} MB can be imported."
            )
        total += len(raw)
        kind = sniff_upload(raw)
        if not kind:
            raise PaperImportError(
                f"“{name}” is not a PDF, a Word (.docx) file or a JPEG/PNG photo. "
                "An old .doc file can be saved as .docx from Word first."
            )
        kinds.append(kind)
    if total > MAX_TOTAL_BYTES:
        raise PaperImportError(f"Those files come to more than {MAX_TOTAL_BYTES // (1024 * 1024)} MB together.")
    if "docx" in kinds:
        if len(files) > 1:
            raise PaperImportError("Import a Word file on its own, not together with other files.")
        return "docx"
    return "pages"


# ── PDFs and photos ─────────────────────────────────────────────────────


@dataclass
class SourcePage:
    number: int
    #: JPEG of the page, ``PAGE_IMAGE_PX`` on its long edge.
    image: bytes
    image_width: int
    image_height: int
    #: The page's own text, empty for a photo or a scan.
    text: str
    ink: PageInk
    #: Placed pictures the PDF itself declares, in page fractions.
    known_figures: Tuple[Box, ...]
    #: How far a crop may be zoomed before it only magnifies pixels.
    crop_zoom: float


@dataclass
class PagedSource:
    doc: object
    pages: List[SourcePage] = field(default_factory=list)

    def crop(self, page_number: int, box: Box) -> Optional[bytes]:
        """The region ``box`` of a page as PNG (JPEG when PNG is too heavy)."""
        fitz = _import_pymupdf()
        page = self.doc.load_page(page_number - 1)
        source = self.pages[page_number - 1]
        rect = page.rect
        clip = fitz.Rect(
            rect.x0 + box[0] * rect.width,
            rect.y0 + box[1] * rect.height,
            rect.x0 + box[2] * rect.width,
            rect.y0 + box[3] * rect.height,
        )
        if clip.width < 2 or clip.height < 2:
            return None
        zoom = min(source.crop_zoom, CROP_MAX_PX / max(clip.width, clip.height))
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
        if min(pixmap.width, pixmap.height) < 24:
            return None
        png = pixmap.tobytes("png")
        if len(png) <= 2 * 1024 * 1024:
            return png
        return pixmap.tobytes("jpeg", jpg_quality=85)

    def close(self) -> None:
        try:
            self.doc.close()
        except Exception:  # pragma: no cover - closing is best effort
            pass


def _gray(page, fitz) -> np.ndarray:
    zoom = ANALYSIS_PX / max(page.rect.width, page.rect.height)
    pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), colorspace=fitz.csGRAY, alpha=False)
    samples = np.frombuffer(pixmap.samples, dtype=np.uint8)
    return samples.reshape(pixmap.height, pixmap.stride)[:, : pixmap.width]


def _known_figures(page) -> Tuple[Tuple[Box, ...], float]:
    """The PDF's placed pictures, and the zoom its largest one supports.

    A picture covering most of the page is a scan of the whole page, not a
    figure: it is left out, but its resolution is what a crop can use.
    """
    rect = page.rect
    boxes: List[Box] = []
    zoom = PDF_CROP_ZOOM
    try:
        infos = page.get_image_info()
    except Exception:  # pragma: no cover - defensive against odd PDFs
        infos = []
    for info in infos:
        x0, y0, x1, y1 = info.get("bbox") or (0, 0, 0, 0)
        box = (
            (x0 - rect.x0) / rect.width,
            (y0 - rect.y0) / rect.height,
            (x1 - rect.x0) / rect.width,
            (y1 - rect.y0) / rect.height,
        )
        box = tuple(min(1.0, max(0.0, v)) for v in box)  # type: ignore[assignment]
        if area(box) >= 0.5:
            width_pt = max(1.0, x1 - x0)
            zoom = max(zoom, min(4.0, float(info.get("width") or 0) / width_pt))
            continue
        if area(box) >= 0.0004:
            boxes.append(box)  # type: ignore[arg-type]
    return tuple(boxes), zoom


def open_pages(files: Sequence[Tuple[str, bytes]]) -> PagedSource:
    """Every PDF page and photo, in the order given, as one paged source."""
    fitz = _import_pymupdf()
    combined = fitz.open()
    photo_widths: Dict[int, int] = {}
    for name, raw in files:
        kind = sniff_upload(raw)
        try:
            if kind == "pdf":
                part = fitz.open(stream=raw, filetype="pdf")
                if part.needs_pass:
                    raise PaperImportError(f"“{name}” is password-protected. Remove the password and try again.")
            else:
                picture = fitz.open(stream=raw, filetype="jpeg" if kind == "image/jpeg" else "png")
                part = fitz.open("pdf", picture.convert_to_pdf())
                info = part[0].get_image_info()
                photo_widths[combined.page_count] = int(info[0].get("width") or 0) if info else 0
        except PaperImportError:
            raise
        except Exception as exc:
            logger.info("Could not open %r: %s", name, exc)
            raise PaperImportError(f"“{name}” could not be opened. It may be damaged.") from exc
        if combined.page_count + part.page_count > MAX_PAGES:
            raise PaperImportError(
                f"That is more than {MAX_PAGES} pages. Import the paper in parts, "
                "or leave out pages that hold no questions (answer keys, blank pages)."
            )
        combined.insert_pdf(part)
        part.close()

    if combined.page_count == 0:
        raise PaperImportError("That file has no pages.")

    source = PagedSource(doc=combined)
    for index in range(combined.page_count):
        page = combined.load_page(index)
        zoom = PAGE_IMAGE_PX / max(page.rect.width, page.rect.height)
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        try:
            image = pixmap.tobytes("jpeg", jpg_quality=80)
        except Exception:  # pragma: no cover - builds without the JPEG encoder
            image = pixmap.tobytes("png")
        if index in photo_widths:
            known: Tuple[Box, ...] = ()
            crop_zoom = max(1.0, photo_widths[index] / max(1.0, page.rect.width))
            text = ""
        else:
            known, crop_zoom = _known_figures(page)
            text = page.get_text("text") or ""
        source.pages.append(
            SourcePage(
                number=index + 1,
                image=image,
                image_width=pixmap.width,
                image_height=pixmap.height,
                text=text,
                ink=analyse_ink(_gray(page, fitz)),
                known_figures=known,
                crop_zoom=crop_zoom,
            )
        )
    return source


# ── Word files ──────────────────────────────────────────────────────────

_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_M = "{http://schemas.openxmlformats.org/officeDocument/2006/math}"
_A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
_R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_V = "{urn:schemas-microsoft-com:vml}"
_WPS = "{http://schemas.microsoft.com/office/word/2010/wordprocessingShape}"

_LETTERS = "abcdefghijklmnopqrstuvwxyz"
_ROMAN = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "xi", "xii", "xiii", "xiv", "xv"]


@dataclass
class DocxSource:
    chunks: List[str]
    #: ``[FIGURE n]`` → the picture's bytes, for those in a format a browser shows.
    figures: Dict[int, bytes]
    warnings: List[str]


class _DocxReader:
    def __init__(self, document):
        self.document = document
        self.figures: Dict[int, bytes] = {}
        self.unusable_figures = 0
        self.drawn_shapes = 0
        self.next_figure = 1
        self.counters: Dict[Tuple[str, int], int] = {}
        self.style_numbering = self._style_numbering()

    def _style_numbering(self) -> Dict[str, Tuple[str, int]]:
        """Numbering that a paragraph style carries ("List Number"), by style id."""
        found: Dict[str, Tuple[str, int]] = {}
        try:
            styles = self.document.styles.element
        except Exception:  # pragma: no cover - a document without a styles part
            return found
        for style in styles.iter(_W + "style"):
            numbering = style.find(f"{_W}pPr/{_W}numPr")
            if numbering is None:
                continue
            num_id = numbering.find(_W + "numId")
            level = numbering.find(_W + "ilvl")
            if num_id is not None:
                found[style.get(_W + "styleId")] = (
                    num_id.get(_W + "val"),
                    int(level.get(_W + "val")) if level is not None else 0,
                )
        return found

    # A run of text, with equations flattened and pictures marked.
    def _inline(self, element, out: List[str]) -> None:
        tag = element.tag
        if tag in (_M + "oMath", _M + "oMathPara"):
            maths = "".join(t.text or "" for t in element.iter(_M + "t")).strip()
            if maths:
                out.append(f"⟦{maths}⟧")
            return
        if tag == _W + "t" and element.text:
            out.append(element.text)
        elif tag == _W + "tab":
            out.append(" ")
        elif tag in (_W + "br", _W + "cr"):
            out.append("\n")
        elif tag == _A + "blip":
            self._figure(element.get(_R + "embed"), out)
        elif tag == _V + "imagedata":
            self._figure(element.get(_R + "id"), out)
        elif tag == _WPS + "wsp":
            self.drawn_shapes += 1
        for child in element:
            self._inline(child, out)

    def _figure(self, relationship: Optional[str], out: List[str]) -> None:
        if not relationship:
            return
        try:
            blob = self.document.part.related_parts[relationship].blob
        except (KeyError, AttributeError):
            return
        if sniff_type(blob) not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
            # EMF / WMF: Word's own vector formats, which no browser displays.
            self.unusable_figures += 1
            return
        number = self.next_figure
        self.next_figure += 1
        self.figures[number] = blob
        out.append(f" [FIGURE {number}] ")

    def _list_label(self, paragraph) -> str:
        """Word's automatic numbering, which is not in the text at all.

        Approximate — decimal, then letters, then roman by level — but enough
        to show where one question ends and the next begins.
        """
        props = paragraph.find(_W + "pPr")
        numbering = props.find(_W + "numPr") if props is not None else None
        style = props.find(_W + "pStyle") if props is not None else None
        if numbering is not None:
            num_id = numbering.find(_W + "numId")
            level_el = numbering.find(_W + "ilvl")
            key = num_id.get(_W + "val") if num_id is not None else "0"
            level = int(level_el.get(_W + "val")) if level_el is not None else 0
        elif style is not None and style.get(_W + "val") in self.style_numbering:
            key, level = self.style_numbering[style.get(_W + "val")]
        else:
            return ""
        if key == "0":
            return ""
        count = self.counters.get((key, level), 0) + 1
        self.counters[(key, level)] = count
        for (other_key, other_level) in list(self.counters):
            if other_key == key and other_level > level:
                del self.counters[(other_key, other_level)]
        if level == 0:
            return f"{count}. "
        if level == 1:
            return f"({_LETTERS[(count - 1) % 26]}) "
        return f"({_ROMAN[(count - 1) % len(_ROMAN)]}) "

    def paragraph(self, element) -> str:
        out: List[str] = []
        for child in element:
            if child.tag != _W + "pPr":
                self._inline(child, out)
        text = "".join(out).strip()
        if not text:
            return ""
        return self._list_label(element) + text

    def table(self, element) -> List[str]:
        rows = []
        for row in element.iter(_W + "tr"):
            cells = []
            for cell in row.findall(_W + "tc"):
                parts = [self.paragraph(p) for p in cell.iter(_W + "p")]
                cells.append(" / ".join(p.replace("\n", " ") for p in parts if p).replace("|", "\\|"))
            if any(cells):
                rows.append("| " + " | ".join(cells) + " |")
        return rows

    def blocks(self) -> List[str]:
        body = self.document.element.body
        out: List[str] = []
        for child in body.iterchildren():
            if child.tag == _W + "p":
                text = self.paragraph(child)
                if text:
                    out.append(text)
            elif child.tag == _W + "tbl":
                out.extend(self.table(child))
        return out


def _chunks(blocks: Sequence[str]) -> List[str]:
    chunks: List[str] = []
    current: List[str] = []
    size = 0
    for block in blocks:
        if current and size + len(block) > DOCX_CHUNK_CHARS:
            chunks.append("\n".join(current))
            current, size = [], 0
        current.append(block)
        size += len(block) + 1
    if current:
        chunks.append("\n".join(current))
    return chunks


def read_docx(raw: bytes) -> DocxSource:
    import docx  # python-docx

    try:
        document = docx.Document(io.BytesIO(raw))
    except Exception as exc:
        raise PaperImportError("That Word file could not be opened. It may be damaged.") from exc
    reader = _DocxReader(document)
    blocks = reader.blocks()
    if not "".join(blocks).strip():
        raise PaperImportError("That Word file has no text to import.")
    chunks = _chunks(blocks)
    if len(chunks) > MAX_PAGES:
        raise PaperImportError("That Word file is too long to import at once. Split it and import each part.")
    warnings: List[str] = []
    if reader.unusable_figures:
        warnings.append(
            f"{reader.unusable_figures} picture(s) in the Word file are in a format browsers cannot show "
            "(EMF/WMF) and were left out. Insert them as PNG or JPEG pictures."
        )
    if reader.drawn_shapes:
        warnings.append(
            f"{reader.drawn_shapes} shape(s) drawn with Word's drawing tools were left out. "
            "Add those figures as pictures."
        )
    return DocxSource(chunks=chunks, figures=reader.figures, warnings=warnings)
