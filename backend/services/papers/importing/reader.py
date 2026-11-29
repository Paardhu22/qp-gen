"""Reading one page of an existing paper with a vision model.

The model is a typist here, not an author: it copies each question as printed
and says where the pictures are. Everything it returns is normalised before
anything else sees it — types onto the editor's vocabulary, maths onto the
``\\( … \\)`` contract, figure boxes into page fractions — so assembly and the
editor never have to second-guess a reply.

A page is read on its own, so a paper is read in parallel. What crosses a page
boundary is said explicitly: ``continues`` for a question split over two pages,
``alternative`` for the second half of an OR pair. ``assemble`` joins them.
"""

from __future__ import annotations

import base64
import json
import logging
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Union

from django.conf import settings

from services.generation.rules.typesetting import (
    normalize_math_text,
    repair_json_backslashes,
    restore_eaten_escapes_deep,
)
from services.llm.openai_client import get_openai_client
from services.papers.importing.errors import PaperImportProviderError
from services.papers.importing.figures import Box, area, clamp

logger = logging.getLogger("[PAPER_IMPORT]")

#: The question shapes the editor lays out, and what the model may call them.
SHAPES: Dict[str, str] = {
    "MCQ": "MCQ",
    "MULTIPLE_CHOICE": "MCQ",
    "ASSERTION_REASON": "ASSERTION_REASON",
    "TRUE_FALSE": "TRUE_FALSE",
    "FILL_IN_THE_BLANK": "FILL_IN_THE_BLANK",
    "FILL_BLANK": "FILL_IN_THE_BLANK",
    "MATCH_THE_FOLLOWING": "MATCH_THE_FOLLOWING",
    "MATCH": "MATCH_THE_FOLLOWING",
    "ONE_WORD": "ONE_WORD",
    "VERY_SHORT_ANSWER": "VERY_SHORT_ANSWER",
    "VERY_SHORT": "VERY_SHORT_ANSWER",
    "SHORT_ANSWER": "SHORT_ANSWER",
    "SHORT": "SHORT_ANSWER",
    "LONG_ANSWER": "LONG_ANSWER",
    "LONG": "LONG_ANSWER",
    "NUMERICAL": "NUMERICAL",
    "CASE_STUDY": "CASE_STUDY",
    "READING_COMP": "READING_COMP",
}

MAX_TEXT_CHARS = 12000
MAX_OPTIONS = 8
MAX_FIGURES = 6

_COMMON_RULES = """Rules:
1. One question item per numbered question. Its sub-parts — (a), (b) or (i), (ii) — stay inside its "text", each starting on a new line with its label, e.g. "(i) Find the mean." A case-based or passage question is ONE item: the passage, then each sub-question, separated by blank lines.
2. Never put the question number or the marks inside "text".
3. Whole-question choice: when the paper offers another version of a whole question — the word OR between two versions, or numbers such as 34(A) and 34(B) — the first version is one item and the second version is ANOTHER item with "alternative": true and the same number. Do not put the (A)/(B) labels in the text. Only when a single sub-part has a choice does the choice stay inside "text": the word OR on a line of its own between the two versions.
4. "options" only for a question answered by choosing one of its labelled options (MCQ, assertion–reason). Give them in order, without their "(A)" / "a." labels. Otherwise "options": []. When the options are pictures, include the picture of all the options as one figure and give "options": [].
5. "continues": true ONLY for the first item on the page, and only when the top of the page continues a question that began earlier (no number is printed for it). Put the rest of that question's text, options and figures there, with "number": "".
6. "marks": the marks printed for that question (a marks column, "[2]", "(3 marks)", "2M"). For a question with sub-parts it is the question's total; where a sub-part offers a choice (OR), count only one of the choices. When none is printed but the section's note says how many each question carries, use that. null when unknown.
7. Mathematics in LaTeX — in "text" AND in every option: inline \\\\( … \\\\), a standalone equation \\\\[ … \\\\]. Every expression with a symbol a keyboard cannot type goes inside the delimiters: fractions, powers, roots, Greek letters, ≤, degrees (\\\\(30^\\\\circ\\\\)), chemical formulas (\\\\(H_2SO_4\\\\)). An option that is an expression is written whole, e.g. "\\\\(\\\\frac{1}{x}\\\\)". Your reply is JSON, so every backslash inside a string is doubled.
8. Tables: one row per line, cells separated by "|", e.g. "| Class | 0-10 | 10-20 |". When the first row is a header, follow it with "|---|---|---|". A table is text — never a figure.
9. Skip what is not paper content: page numbers, running headers and footers, watermarks, "P.T.O.", "Page 2 of 8", notes about the printing, "*** End of paper ***".
10. Keep a fill-in-the-blank gap as a run of underscores: "______".
11. An alternative printed for visually impaired candidates is its OWN question item, placed straight after the question it replaces, with the same number, "alternative": true, its "text" starting with the line "For visually impaired candidates:", and its own options in its own "options".
12. "type" is one of: MCQ, ASSERTION_REASON, TRUE_FALSE, FILL_IN_THE_BLANK, MATCH_THE_FOLLOWING, ONE_WORD, VERY_SHORT_ANSWER, SHORT_ANSWER, LONG_ANSWER, NUMERICAL, CASE_STUDY, READING_COMP.
13. Directions printed once for several questions — for example "In questions 19 and 20, a statement of Assertion (A) is followed by a statement of Reason (R). Choose the correct option:" with the four options listed once — are ONE "directions" item, placed where they are printed. They are neither a section nor a question. Questions after them that use those shared options get "options": []."""

_SCHEMA = """Return ONLY a JSON object:
{
  "paper": {"title": "", "subject": "", "class": "", "duration": "", "max_marks": null},
  "instructions": ["<each general instruction, in order, without its number>"],
  "items": [<in reading order>]
}

"paper" holds only what %(where)s prints in the paper's heading (exam name, subject, class or grade, time allowed, maximum marks); leave a field empty when it is not printed there. "instructions" holds the paper's general instructions when %(where)s prints them, else [].

Each item is one of:
  {"kind": "section", "title": "<the heading as printed, e.g. SECTION A>", "note": "<the line under it saying what the section holds, or empty>"}
  {"kind": "directions", "text": "<directions printed once for the questions that follow>", "options": ["<options printed once for those questions, without labels>"]}
  {"kind": "question",
   "number": "<the question number as printed, e.g. 7>",
   "continues": false,
   "alternative": false,
   "type": "<see rule 12>",
   "text": "<the question, without its number, its marks or its options>",
   "options": ["<first option without its label>", "..."],
   "marks": <integer, or null>,
   "figures": [%(figure)s]}
"""

PAGE_PROMPT = (
    "You transcribe ONE page of an existing printed exam question paper into JSON, so the paper "
    "can be re-typeset in a different layout. You are a careful typist, not an author: copy every "
    "question exactly as printed. Never solve, reword, correct, shorten, translate or add anything.\n\n"
    + _SCHEMA % {
        "where": "this page",
        "figure": '{"box": [x0, y0, x1, y1], "description": "<one sentence: what the picture shows>"}',
    }
    + "\n"
    + _COMMON_RULES
    + "\n14. Figures: every diagram, graph, chart, map, photograph or drawn shape that belongs to a "
    "question gets an entry in its \"figures\". \"box\" is its bounding box on THIS page image: x0,y0 the "
    "top-left corner and x1,y1 the bottom-right, in thousandths of the page image's width and height "
    "(integers 0–1000 from the top-left). Include the labels written on or beside the drawing. Never "
    "box text, tables, blank answer lines, logos or page decorations."
)

TEXT_PROMPT = (
    "You are given part of the text of an existing exam question paper, taken from a Word document, "
    "and you turn it into JSON so the paper can be re-typeset in a different layout. You are a careful "
    "typist, not an author: copy every question exactly as written. Never solve, reword, correct, "
    "shorten, translate or add anything.\n\n"
    "How the text was taken out of Word: paragraphs are lines; a table row is a line of cells "
    "separated by \"|\"; Word's automatic numbering is shown as \"1. \", \"(a) \", \"(i) \" at the start "
    "of a line (it may not match the printed style); an equation is flattened between ⟦ and ⟧ — "
    "rewrite it in LaTeX; [FIGURE n] marks where picture n sits.\n\n"
    + _SCHEMA % {"where": "this part", "figure": '{"ref": <n from [FIGURE n]>}'}
    + "\n"
    + _COMMON_RULES
    + "\n14. Figures: each [FIGURE n] belongs to the question it sits in (or the one it directly "
    "follows); list it there as {\"ref\": n}. A paper laid out as a table (question number | question "
    "| marks) is still read question by question."
)


# ── What a page holds ───────────────────────────────────────────────────


@dataclass
class FigureRef:
    #: Where the figure is, in page fractions (pages only). The model's guess
    #: until ``service`` locates it on the page.
    box: Optional[Box] = None
    #: Which ``[FIGURE n]`` it is (Word only).
    ref: Optional[int] = None
    description: str = ""
    page: Optional[int] = None
    #: "model" (a guess), "detected" (snapped to the page) or "embedded" (Word).
    how: str = "model"


@dataclass
class ReadSection:
    title: str
    note: str = ""


@dataclass
class ReadDirections:
    """Directions printed once for the questions after them, with any options
    those questions share (the assertion–reason four, printed once)."""

    text: str
    options: List[str] = field(default_factory=list)


@dataclass
class ReadQuestion:
    number: str
    text: str
    type: str
    options: List[str] = field(default_factory=list)
    marks: Optional[int] = None
    continues: bool = False
    alternative: bool = False
    figures: List[FigureRef] = field(default_factory=list)


@dataclass
class PageReading:
    page: int
    paper: Dict[str, str] = field(default_factory=dict)
    instructions: List[str] = field(default_factory=list)
    items: List[Union[ReadSection, ReadDirections, ReadQuestion]] = field(default_factory=list)


# ── Asking ──────────────────────────────────────────────────────────────


def model_name() -> str:
    return (
        str(getattr(settings, "PAPER_IMPORT_MODEL", "") or "").strip()
        or getattr(settings, "OPENAI_VISION_MODEL", "")
        or getattr(settings, "OPENAI_MODEL", "gpt-4.1-mini")
    )


def page_messages(*, image: bytes, text_layer: str, page: int, pages: int) -> List[Dict[str, Any]]:
    """The request for one page. Pure, so it can be inspected in tests."""
    lines = [f"Page {page} of {pages}."]
    layer = text_layer.strip()
    if len(layer) >= 40 and getattr(settings, "PAPER_IMPORT_TEXT_LAYER", True):
        # Measured on a CBSE paper: with the layer the model stopped misreading
        # symbols (≠ read as ±, "(-1)" as "(x - 1)"), but copied its flattened
        # exponents ("cos 2A" for cos²A). Hence the warning.
        lines.append(
            "\nThe page's own text layer, to help with spelling, digits and symbols only. It loses "
            "superscripts and subscripts (x² appears as x2, H₂O as H2O, cos²A as cos2A) and scrambles "
            "fractions: every exponent, index, fraction and the order and layout come from the "
            "image.\n<<<\n" + layer[:6000] + "\n>>>"
        )
    kind = "jpeg" if image[:2] == b"\xff\xd8" else "png"
    return [
        {"role": "system", "content": PAGE_PROMPT},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "\n".join(lines)},
                {
                    "type": "image_url",
                    "image_url": {
                        "url": f"data:image/{kind};base64,{base64.b64encode(image).decode('ascii')}",
                        "detail": "high",
                    },
                },
            ],
        },
    ]


def text_messages(*, text: str, part: int, parts: int) -> List[Dict[str, Any]]:
    return [
        {"role": "system", "content": TEXT_PROMPT},
        {"role": "user", "content": f"Part {part} of {parts}.\n<<<\n{text}\n>>>"},
    ]


def complete(messages: List[Dict[str, Any]]) -> Dict[str, Any]:
    """One JSON-mode call. Returns ``{"reply": dict, "usage": …, "model": str}``.

    Usage is returned rather than recorded: this runs on worker threads, and the
    usage row is written from the request's own thread and connection.
    """
    model = model_name()
    kwargs: Dict[str, Any] = dict(
        model=model,
        messages=messages,
        response_format={"type": "json_object"},
        max_completion_tokens=8000,
    )
    if model.startswith(("gpt-5", "o1", "o3", "o4")):
        kwargs["reasoning_effort"] = "low"
    else:
        kwargs["temperature"] = 0
    try:
        completion = get_openai_client().chat.completions.create(**kwargs)
    except Exception as exc:
        logger.error("Paper import call failed: %s", exc, exc_info=True)
        raise PaperImportProviderError("The paper could not be read right now. Try again in a moment.") from exc
    raw = (completion.choices[0].message.content or "").strip()
    reply = parse_reply(raw)
    if reply is None:
        logger.warning("Paper import reply was not JSON: %.300r", raw)
        raise PaperImportProviderError("The AI's reading of the page could not be understood. Try again.")
    return {"reply": reply, "usage": completion.usage, "model": model}


def parse_reply(raw: str) -> Optional[Dict[str, Any]]:
    """The reply as an object, tolerating a code fence and single backslashes."""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        return None
    body = text[start : end + 1]
    for candidate in (body, repair_json_backslashes(body)):
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            # Before any strip: a form feed from "\frac" is whitespace to strip().
            return restore_eaten_escapes_deep(parsed)
    return None


# ── Normalising ─────────────────────────────────────────────────────────

_OPTION_LABEL = re.compile(r"^\s*\(?\s*(?:[A-Ha-h]|[1-8]|i{1,3}|iv|v)\s*[.)\]]\s+")
_LATEX_COMMAND = re.compile(r"\\[A-Za-z]+")
_TEXT_ARGUMENT = re.compile(r"\\(?:text|mathrm|mbox)\{[^{}]*\}")
#: A word of prose: three letters or more that are not a maths function name.
_PROSE_WORD = re.compile(
    r"(?<![A-Za-z])(?!(?:sin|cos|tan|cot|sec|csc|cosec|log|ln|exp|lim|max|min|mod)(?![A-Za-z]))[A-Za-z]{3,}"
)
_DIRECTIONS_TITLE = re.compile(r"^\W*(?:directions?|instructions?)\b", re.IGNORECASE)


_MATH_ALPHANUMERIC = re.compile("[\U0001D400-\U0001D7FF]")


def plain_letters(text: str) -> str:
    """𝑥 → x. A PDF's text layer sets maths in the Unicode maths alphabets, and
    the model copies them; KaTeX and the Word export then show a different
    glyph, or none. Only that block is folded — NFKC on the whole text would
    also turn "cm²" into "cm2"."""
    return _MATH_ALPHANUMERIC.sub(lambda m: unicodedata.normalize("NFKC", m.group(0)), text)


def _plain(value: Any, limit: int = 200) -> str:
    return " ".join(plain_letters(str(value or "")).split())[:limit]


def clean_text(value: Any) -> str:
    """Question text on the maths contract, line breaks kept."""
    text = "\n".join(line.rstrip() for line in plain_letters(str(value or "")).strip().splitlines())
    text = re.sub(r"\n{3,}", "\n\n", text)
    return normalize_math_text(text)[:MAX_TEXT_CHARS].strip()


_DELIMITED = re.compile(r"\\\(.+?\\\)|\\\[.+?\\\]", re.DOTALL)


def _balance_delimiters(text: str) -> str:
    """Undo half-written maths delimiters before they are taken at their word.

    "\\[\\frac{\\pi}{6}\\right] cm" is a square bracket written as a display
    opener, with ``\\left`` forgotten: as delimiters it swallows the rest of
    the option. Unpaired openers become plain brackets, and a ``\\right``
    with no ``\\left`` loses its command, which KaTeX would reject.
    """
    if text.count("\\[") != text.count("\\]"):
        text = text.replace("\\[", "[").replace("\\]", "]")
    if text.count("\\(") != text.count("\\)"):
        text = text.replace("\\(", "(").replace("\\)", ")")
    if "\\right" in text and "\\left" not in text:
        text = re.sub(r"\\right\s*", "", text)
    return text


def clean_option(value: Any) -> str:
    """One option, its label removed and its maths delimited.

    An option that is nothing but an expression is wrapped whole. The general
    bare-LaTeX rescue wraps token by token, which is right for a stray ``x^2``
    in a sentence but cuts ``\\left[\\frac{\\pi}{6} - \\frac{\\sqrt3}{4}\\right]``
    into pieces KaTeX cannot render.
    """
    text = " ".join(plain_letters(str(value or "")).split())
    text = _OPTION_LABEL.sub("", text, count=1)
    if not text:
        return ""
    text = _balance_delimiters(text)
    if not _DELIMITED.search(text) and re.search(r"[\\^_]", text):
        prose = _LATEX_COMMAND.sub(" ", _TEXT_ARGUMENT.sub(" ", text))
        if not _PROSE_WORD.search(prose):
            return f"\\({text}\\)"
    return normalize_math_text(text)


_VISUALLY_IMPAIRED = re.compile(r"visually\s+impaired", re.IGNORECASE)


def _visually_impaired_options(text: str, options: List[str]) -> tuple:
    """Give a visually-impaired alternative its own options back.

    CBSE prints an alternative MCQ for visually impaired candidates under the
    main one. Asked to keep its options in the text, the model sometimes lists
    all eight as the question's options instead, and the box would print
    (A)–(H). Eight options and that heading can only mean four and four.
    """
    if len(options) != 8 or not _VISUALLY_IMPAIRED.search(text):
        return text, options
    lines = [f"({label}) {option}" for label, option in zip("ABCD", options[4:])]
    return text.rstrip() + "\n" + "\n".join(lines), options[:4]


def shape_of(raw_type: Any, has_options: bool) -> str:
    key = re.sub(r"[\s-]+", "_", str(raw_type or "").strip().upper())
    shape = SHAPES.get(key, "")
    if not shape:
        return "MCQ" if has_options else "SHORT_ANSWER"
    if shape == "MCQ" and not has_options:
        return "SHORT_ANSWER"
    return shape


def _marks(value: Any) -> Optional[int]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number <= 0 or number > 100:
        return None
    return int(round(number))


def _box(value: Any) -> Optional[Box]:
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    try:
        x0, y0, x1, y1 = (float(v) for v in value)
    except (TypeError, ValueError):
        return None
    # Thousandths, as asked; a reply in fractions is accepted as it is.
    scale = 1000.0 if max(x0, y0, x1, y1) > 1.5 else 1.0
    box = clamp((x0 / scale, y0 / scale, x1 / scale, y1 / scale))
    return box if area(box) >= 0.0004 else None


def _figures(value: Any) -> List[FigureRef]:
    out: List[FigureRef] = []
    for entry in value if isinstance(value, list) else []:
        if not isinstance(entry, dict):
            continue
        description = _plain(entry.get("description"), 200)
        ref = entry.get("ref")
        if isinstance(ref, (int, float)) or (isinstance(ref, str) and ref.strip().isdigit()):
            out.append(FigureRef(ref=int(ref), description=description))
        else:
            box = _box(entry.get("box"))
            if box is not None:
                out.append(FigureRef(box=box, description=description))
        if len(out) >= MAX_FIGURES:
            break
    return out


def normalize_reading(reply: Dict[str, Any], page: int) -> PageReading:
    """A model reply as a ``PageReading``. Never raises: junk is dropped."""
    paper_raw = reply.get("paper") if isinstance(reply.get("paper"), dict) else {}
    paper = {
        "title": _plain(paper_raw.get("title")),
        "subject": _plain(paper_raw.get("subject"), 80),
        "className": _plain(paper_raw.get("class"), 40),
        "duration": _plain(paper_raw.get("duration"), 60),
        "maxMarks": str(_marks(paper_raw.get("max_marks")) or ""),
    }
    instructions = [
        clean_text(line)
        for line in (reply.get("instructions") if isinstance(reply.get("instructions"), list) else [])
        if str(line or "").strip()
    ][:40]

    items: List[Union[ReadSection, ReadQuestion]] = []
    for raw in reply.get("items") if isinstance(reply.get("items"), list) else []:
        if not isinstance(raw, dict):
            continue
        if raw.get("kind") == "section":
            title = _plain(raw.get("title"))
            note = _plain(raw.get("note"), 500)
            if _DIRECTIONS_TITLE.match(title):
                # "DIRECTIONS" is not a section, however it is printed.
                if note:
                    items.append(ReadDirections(text=note))
            elif title:
                items.append(ReadSection(title=title, note=note))
            continue
        if raw.get("kind") == "directions":
            text = clean_text(raw.get("text"))
            options = [o for o in (clean_option(v) for v in (raw.get("options") or [])[:MAX_OPTIONS]) if o]
            if text or options:
                items.append(ReadDirections(text=text, options=options))
            continue
        text = clean_text(raw.get("text"))
        options = [o for o in (clean_option(v) for v in (raw.get("options") or [])[:MAX_OPTIONS]) if o]
        text, options = _visually_impaired_options(text, options)
        figures = _figures(raw.get("figures"))
        if not text and not options and not figures:
            continue
        items.append(
            ReadQuestion(
                number=_plain(raw.get("number"), 12),
                text=text,
                type=shape_of(raw.get("type"), bool(options)),
                options=options,
                marks=_marks(raw.get("marks")),
                continues=bool(raw.get("continues")),
                alternative=bool(raw.get("alternative")),
                figures=figures,
            )
        )
    return PageReading(page=page, paper=paper, instructions=instructions, items=items)
