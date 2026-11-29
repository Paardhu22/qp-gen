"""Joining a paper's pages back into one paper.

Each page was read on its own, so what crosses a page boundary has to be put
back together here: a question that runs onto the next page, the OR version of
a question printed overleaf, a section heading repeated at the top of a page.
This module is pure — no model, no storage — so all of it is tested directly.

It also says what it could not be sure of, as warnings for the preview: a
question number with no question, marks that were not printed, marks that do
not add up to the paper's total. An import is only useful if the teacher knows
which parts to check.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Union

from services.papers.importing.reader import (
    FigureRef,
    PageReading,
    ReadDirections,
    ReadQuestion,
    ReadSection,
)

#: Shapes whose text is a passage with its sub-questions. An "(A) … OR (B) …"
#: inside one is a sub-part's choice, never a choice of the whole question.
COMPOSITE_SHAPES = {"CASE_STUDY", "READING_COMP"}


@dataclass
class Question:
    number: str
    text: str
    type: str
    options: List[str]
    marks: Optional[int]
    page: int
    figures: List[FigureRef] = field(default_factory=list)
    marks_guessed: bool = False


@dataclass
class OrGroup:
    alternatives: List[Question]


@dataclass
class Directions:
    """Directions printed between questions, kept where they were printed."""

    text: str


Entry = Union[Question, OrGroup, Directions]

#: Shapes that take a set of shared options printed once in directions.
SHARES_OPTIONS = {"ASSERTION_REASON", "MCQ"}


@dataclass
class Section:
    title: str = ""
    note: str = ""
    entries: List[Entry] = field(default_factory=list)


@dataclass
class AssembledPaper:
    paper: Dict[str, str]
    instructions: List[str]
    sections: List[Section]
    warnings: List[str]

    def questions(self) -> List[Question]:
        out: List[Question] = []
        for section in self.sections:
            for entry in section.entries:
                out.extend(_versions(entry))
        return out

    def total_marks(self) -> int:
        total = 0
        for section in self.sections:
            for entry in section.entries:
                # An OR group is one question the student answers.
                total += max((q.marks or 0 for q in _versions(entry)), default=0)
        return total


def _versions(entry: Entry) -> List[Question]:
    if isinstance(entry, OrGroup):
        return entry.alternatives
    if isinstance(entry, Question):
        return [entry]
    return []


# ── Numbers and marks ───────────────────────────────────────────────────

_NUMBER = re.compile(r"^\s*(?:Q\.?\s*)?(\d{1,3})\s*\.?\s*(?:\(?\s*([A-Z])\s*\)?)?\s*\.?\s*$", re.IGNORECASE)
_MARKS_EACH = re.compile(r"(\d+)\s*marks?\s+each|each\D{0,40}?(\d+)\s*marks?", re.IGNORECASE)
_ANY_MARKS = re.compile(r"\d+\s*marks?\b", re.IGNORECASE)


def base_number(number: str) -> Optional[int]:
    match = _NUMBER.match(number or "")
    return int(match.group(1)) if match else None


def choice_letter(number: str) -> str:
    """The "A" of "34(A)" — an upper-case letter only: "5(a)" is a sub-part."""
    match = _NUMBER.match(number or "")
    letter = match.group(2) if match else None
    return letter if letter and letter.isupper() else ""


def marks_from_note(note: str) -> Optional[int]:
    """"Section A has 20 questions of 1 mark each" → 1."""
    match = _MARKS_EACH.search(note or "")
    if not match:
        return None
    value = int(match.group(1) or match.group(2))
    return value if 0 < value <= 100 else None


def note_is_definitive(note: str) -> bool:
    """A note that names one mark value for every question in its section.

    "4 questions of 5 marks each" settles every question's marks — better than
    a marks column the model may have summed across an OR. "3 questions of 2
    marks each and 1 of 4 marks" does not, so it only fills gaps.
    """
    return marks_from_note(note) is not None and len(_ANY_MARKS.findall(note or "")) == 1


# ── An OR written inside one question ───────────────────────────────────

_CHOICE_LINE = re.compile(r"^\s*\(([A-Z])\)\s*")


def split_inline_choice(question: Question) -> List[Question]:
    """``(A) … OR (B) …`` written into one question, as its alternatives.

    The model is asked to give each version its own item but sometimes keeps
    them together. Only a question that *starts* with "(A)" and continues
    "OR" / "(B)" in sequence is split; anything else is left whole.
    """
    if question.type in COMPOSITE_SHAPES or question.options:
        return [question]
    lines = question.text.split("\n")
    first = next((i for i, line in enumerate(lines) if line.strip()), None)
    if first is None or not _CHOICE_LINE.match(lines[first]) or _CHOICE_LINE.match(lines[first]).group(1) != "A":
        return [question]

    parts: List[List[str]] = [[_CHOICE_LINE.sub("", lines[first], count=1)]]
    expected = "B"
    i = first + 1
    while i < len(lines):
        line = lines[i]
        if line.strip().upper() == "OR":
            j = i + 1
            while j < len(lines) and not lines[j].strip():
                j += 1
            match = _CHOICE_LINE.match(lines[j]) if j < len(lines) else None
            if match and match.group(1) == expected:
                parts.append([_CHOICE_LINE.sub("", lines[j], count=1)])
                expected = chr(ord(expected) + 1)
                i = j + 1
                continue
        parts[-1].append(line)
        i += 1
    if len(parts) < 2:
        return [question]
    out = []
    for index, part in enumerate(parts):
        text = "\n".join(part).strip()
        out.append(
            Question(
                number=question.number,
                text=text,
                type=question.type,
                options=[],
                marks=question.marks,
                page=question.page,
                # Which version a picture belongs to is not knowable from the
                # text; it stays with the first, where the teacher will see it.
                figures=list(question.figures) if index == 0 else [],
            )
        )
    return out


# ── Assembly ────────────────────────────────────────────────────────────


def _last_question(section: Section) -> Optional[Question]:
    """The question a continuation or an OR version would attach to. None
    after directions: nothing continues across them."""
    if not section.entries:
        return None
    versions = _versions(section.entries[-1])
    return versions[-1] if versions else None


def _merge_into(target: Question, piece: ReadQuestion) -> None:
    if piece.text:
        target.text = f"{target.text}\n{piece.text}".strip() if target.text else piece.text
    target.options.extend(piece.options)
    target.figures.extend(piece.figures)
    if target.marks is None:
        target.marks = piece.marks


def _add_alternative(section: Section, question: Question) -> bool:
    if not section.entries:
        return False
    last = section.entries[-1]
    if isinstance(last, OrGroup):
        last.alternatives.append(question)
    elif isinstance(last, Question):
        section.entries[-1] = OrGroup(alternatives=[last, question])
    else:
        return False
    return True


_VISUALLY_IMPAIRED = re.compile(r"^\W*for\s+(?:the\s+)?visually\s+impaired", re.IGNORECASE)


def _fold_visually_impaired(target: Question, item: ReadQuestion) -> None:
    """A version for visually impaired candidates is part of its question.

    It is not a choice every student has, so it must not become an OR branch,
    which the paper would print as "7(A) … OR 7(B)". It goes back into the
    question's text, its options as lines, where the model was asked to put it.
    """
    lines = [item.text] + [f"({chr(65 + i)}) {option}" for i, option in enumerate(item.options)]
    target.text = f"{target.text}\n\n" + "\n".join(line for line in lines if line)
    target.figures.extend(item.figures)


def _is_alternative(section: Section, item: ReadQuestion) -> bool:
    if item.alternative:
        return True
    # "34(A)" then "34(B)": the same question, offered twice.
    previous = _last_question(section)
    if previous is None or not choice_letter(item.number) or choice_letter(item.number) == "A":
        return False
    return base_number(previous.number) is not None and base_number(previous.number) == base_number(item.number)


def assemble(readings: Sequence[PageReading]) -> AssembledPaper:
    paper: Dict[str, str] = {}
    instructions: List[str] = []
    sections: List[Section] = [Section()]
    shared_options: List[str] = []

    for reading in sorted(readings, key=lambda r: r.page):
        for key, value in reading.paper.items():
            if value and not paper.get(key):
                paper[key] = value
        for line in reading.instructions:
            if line and line not in instructions:
                instructions.append(line)

        for position, item in enumerate(reading.items):
            current = sections[-1]
            if isinstance(item, ReadSection):
                if current.title.strip().lower() == item.title.strip().lower():
                    # The heading repeated at the top of the next page.
                    current.note = current.note or item.note
                elif not current.title and not current.entries:
                    current.title, current.note = item.title, item.note
                else:
                    sections.append(Section(title=item.title, note=item.note))
                shared_options = []
                continue
            if isinstance(item, ReadDirections):
                if item.text:
                    current.entries.append(Directions(text=item.text))
                shared_options = list(item.options)
                continue

            previous = _last_question(current)
            # An unnumbered first item in a paper that numbers its questions
            # is the rest of the question the last page ended on.
            continues = item.continues or (
                position == 0 and not item.number and previous is not None and bool(previous.number)
            )
            if continues and previous is not None:
                _merge_into(previous, item)
                continue

            if previous is not None and _VISUALLY_IMPAIRED.match(item.text):
                _fold_visually_impaired(previous, item)
                continue

            options = list(item.options)
            if not options and shared_options and item.type in SHARES_OPTIONS:
                # The assertion–reason four, printed once above the questions.
                options = list(shared_options)
            question = Question(
                number=item.number,
                text=item.text,
                type=item.type,
                options=options,
                marks=item.marks,
                page=reading.page,
                figures=list(item.figures),
            )
            if _is_alternative(current, item) and _add_alternative(current, question):
                continue
            versions = split_inline_choice(question)
            current.entries.append(versions[0] if len(versions) == 1 else OrGroup(alternatives=versions))

    sections = [s for s in sections if s.entries or s.title]
    _fill_marks(sections)
    result = AssembledPaper(paper=paper, instructions=instructions, sections=sections, warnings=[])
    result.warnings = _warnings(result)
    return result


def _fill_marks(sections: List[Section]) -> None:
    for section in sections:
        default = marks_from_note(section.note)
        definitive = note_is_definitive(section.note)
        previous: Optional[int] = None
        for entry in section.entries:
            group = _versions(entry)
            if not group:
                continue
            known = next((q.marks for q in group if q.marks), None)
            for question in group:
                if definitive:
                    question.marks = default
                    continue
                if question.marks:
                    continue
                if known:
                    question.marks = known
                elif default:
                    question.marks = default
                else:
                    question.marks = previous or 1
                    question.marks_guessed = True
            previous = group[0].marks


def _warnings(paper: AssembledPaper) -> List[str]:
    warnings: List[str] = []
    numbers = sorted({n for n in (base_number(q.number) for q in paper.questions()) if n is not None})
    if len(numbers) >= 3:
        missing = sorted(set(range(numbers[0], numbers[-1] + 1)) - set(numbers))
        if missing and len(missing) <= 10:
            listed = ", ".join(str(n) for n in missing)
            warnings.append(
                f"Question{'s' if len(missing) > 1 else ''} {listed} {'were' if len(missing) > 1 else 'was'} "
                "not found. Compare with the original before using the paper."
            )
    guessed = sum(1 for q in paper.questions() if q.marks_guessed)
    if guessed:
        warnings.append(
            f"Marks were not printed for {guessed} question{'s' if guessed > 1 else ''}; "
            "they are marked “check” below."
        )
    stated = int(paper.paper.get("maxMarks") or 0)
    total = paper.total_marks()
    if stated and total and stated != total:
        warnings.append(f"The questions add up to {total} marks, but the paper says {stated}.")
    return warnings
