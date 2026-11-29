"""Importing an existing paper: finding its figures, reading its pages, joining them.

The model is stubbed everywhere. What is tested is everything around it: that
a figure is cropped from where it really is rather than where the model said,
that a reply is normalised onto the editor's vocabulary, and that pages are
joined back into one paper the way the printed paper reads.
"""

from __future__ import annotations

import io
import json
import re
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from django.test import SimpleTestCase

from services.generation import image_question as I
from services.generation.tests.test_image_question import FakeStorage, png
from services.papers.importing import assemble as A
from services.papers.importing import documents as D
from services.papers.importing import figures as F
from services.papers.importing import reader as R
from services.papers.importing import service as S
from services.papers.importing.errors import PaperImportError, PaperImportProviderError
from services.sources.pdf import _import_pymupdf

fitz = _import_pymupdf()


# ── Helpers ─────────────────────────────────────────────────────────────


def blank_page(height=1100, width=778):
    return np.full((height, width), 255, dtype=np.uint8)


def write_text_lines(page, top, bottom, left=60, right=700, line=22):
    """Rows of word-sized ink blocks, the way a page of text looks to the detector."""
    for y in range(top, bottom, line):
        x = left
        while x < right - 40:
            page[y : y + 10, x : x + 34] = 30
            x += 46


def draw_figure(page, x0, y0, x1, y1):
    """A framed figure with a diagonal: one connected region several lines tall."""
    page[y0 : y0 + 2, x0:x1] = 0
    page[y1 - 2 : y1, x0:x1] = 0
    page[y0:y1, x0 : x0 + 2] = 0
    page[y0:y1, x1 - 2 : x1] = 0
    for t in range(0, min(x1 - x0, y1 - y0)):
        page[y0 + t, x0 + t] = 0
        page[y0 + t, x0 + t + 1] = 0


def frac(page, x0, y0, x1, y1):
    h, w = page.shape
    return (x0 / w, y0 / h, x1 / w, y1 / h)


class StubModel:
    """A chat client whose reply depends on the page or part it is asked about."""

    def __init__(self, replies):
        self.replies = replies
        self.calls = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        content = kwargs["messages"][1]["content"]
        text = content if isinstance(content, str) else content[0]["text"]
        number = int(re.search(r"(?:Page|Part) (\d+) of", text).group(1))
        reply = self.replies.get(number, {"items": []})
        if isinstance(reply, Exception):
            raise reply
        body = reply if isinstance(reply, str) else json.dumps(reply)
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=body))],
            usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5, total_tokens=15),
        )

    def client(self):
        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=self.create)))


def question(number, text, **extra):
    return {"kind": "question", "number": number, "text": text, "type": extra.pop("type", "SHORT_ANSWER"),
            "options": [], "marks": extra.pop("marks", None), "figures": [], **extra}


def reading(page, *items, paper=None, instructions=None):
    return R.normalize_reading(
        {"paper": paper or {}, "instructions": instructions or [], "items": list(items)}, page
    )


# ── Figures ─────────────────────────────────────────────────────────────


class FigureDetectionTests(SimpleTestCase):
    def test_text_is_not_a_figure_candidate(self):
        page = blank_page()
        write_text_lines(page, 80, 600)
        ink = F.analyse_ink(page)
        self.assertEqual(F.figure_candidates(ink), [])
        self.assertAlmostEqual(ink.line_height, 10 / 1100, delta=0.004)

    def test_a_loose_model_box_snaps_to_the_drawing(self):
        page = blank_page()
        write_text_lines(page, 80, 300)
        draw_figure(page, 200, 360, 520, 600)
        write_text_lines(page, 660, 900)
        ink = F.analyse_ink(page)
        truth = frac(page, 200, 360, 520, 600)
        # The model's box takes in a line of text above and spills right.
        pointer = (0.05, 0.28, 0.95, 0.58)
        [located] = F.locate_figures([pointer], ink)
        self.assertEqual(located.how, "detected")
        self.assertGreater(F.iou(located.box, truth), 0.85)

    def test_a_model_box_beside_the_drawing_still_finds_it(self):
        page = blank_page()
        draw_figure(page, 120, 700, 420, 900)
        ink = F.analyse_ink(page)
        # Measured on real replies: a box a third of the page away from the figure.
        [located] = F.locate_figures([(0.1, 0.27, 0.47, 0.59)], ink)
        self.assertEqual(located.how, "detected")
        self.assertGreater(F.iou(located.box, frac(page, 120, 700, 420, 900)), 0.8)

    def test_labels_written_next_to_a_drawing_are_kept(self):
        page = blank_page()
        draw_figure(page, 200, 300, 500, 560)
        page[565:577, 190:198] = 0  # a vertex label just below the corner
        ink = F.analyse_ink(page)
        [located] = F.locate_figures([(0.2, 0.25, 0.7, 0.5)], ink)
        self.assertGreaterEqual(located.box[3], 577 / 1100)

    def test_with_nothing_to_snap_to_the_model_box_is_used_and_flagged(self):
        page = blank_page()
        write_text_lines(page, 80, 1000)
        [located] = F.locate_figures([(0.2, 0.3, 0.6, 0.5)], F.analyse_ink(page))
        self.assertEqual(located.how, "model")

    def test_a_page_wide_table_grid_is_not_a_candidate(self):
        page = blank_page()
        page[40:42, 20:760] = 0
        page[1040:1042, 20:760] = 0
        page[40:1042, 20:22] = 0
        page[40:1042, 758:760] = 0
        self.assertEqual(F.figure_candidates(F.analyse_ink(page)), [])

    def test_a_shaded_photo_reads_like_a_clean_page(self):
        page = blank_page().astype(np.float32)
        write_text_lines(page, 80, 300)
        draw_figure(page, 200, 360, 520, 600)
        shade = np.linspace(1.0, 0.5, page.shape[1])[None, :]
        noise = np.random.default_rng(3).normal(0, 6, page.shape)
        photo = np.clip(page * shade + noise, 0, 255).astype(np.uint8)
        [located] = F.locate_figures([(0.1, 0.3, 0.9, 0.6)], F.analyse_ink(photo))
        self.assertEqual(located.how, "detected")
        self.assertGreater(F.iou(located.box, frac(page, 200, 360, 520, 600)), 0.8)

    def test_known_pdf_images_are_candidates(self):
        page = blank_page()
        known = (0.3, 0.3, 0.6, 0.5)
        [located] = F.locate_figures([(0.25, 0.25, 0.7, 0.6)], F.analyse_ink(page), known=[known])
        self.assertEqual(located.how, "detected")
        self.assertGreater(F.iou(located.box, known), 0.9)


# ── Reading a page ──────────────────────────────────────────────────────


class ReplyNormalisationTests(SimpleTestCase):
    def test_a_reply_with_single_backslashes_still_parses_and_keeps_its_latex(self):
        raw = '{"items": [{"kind": "question", "number": "1", "text": "Find \\(\\frac{1}{2}\\)", "options": []}]}'
        parsed = R.parse_reply(raw)
        self.assertEqual(parsed["items"][0]["text"], "Find \\(\\frac{1}{2}\\)")

    def test_a_valid_reply_that_ate_a_frac_gets_it_back(self):
        parsed = R.parse_reply(json.dumps({"items": [{"text": "\x0crac{1}{2}"}]}))
        self.assertEqual(parsed["items"][0]["text"], "\\frac{1}{2}")

    def test_an_expression_option_is_wrapped_whole(self):
        self.assertEqual(
            R.clean_option("4\\left[\\frac{\\pi}{12} - \\frac{\\sqrt{3}}{4}\\right] \\text{ cm}^2"),
            "\\(4\\left[\\frac{\\pi}{12} - \\frac{\\sqrt{3}}{4}\\right] \\text{ cm}^2\\)",
        )
        self.assertEqual(R.clean_option("(B) x^2"), "\\(x^2\\)")
        self.assertEqual(R.clean_option("None of these"), "None of these")

    def test_a_half_written_display_opener_is_a_bracket(self):
        self.assertEqual(
            R.clean_option("\\[\\frac{\\pi}{6}\\right] cm^2"), "\\([\\frac{\\pi}{6}] cm^2\\)"
        )

    def test_maths_alphabet_letters_from_a_text_layer_become_plain(self):
        self.assertEqual(R.clean_text("\\(a\U0001D465^2\\)"), "\\(ax^2\\)")
        self.assertEqual(R.clean_text("area in cm²"), "area in cm²")

    def test_types_land_on_the_editor_shapes(self):
        self.assertEqual(R.shape_of("mcq", True), "MCQ")
        self.assertEqual(R.shape_of("MCQ", False), "SHORT_ANSWER")
        self.assertEqual(R.shape_of("Fill blank", False), "FILL_IN_THE_BLANK")
        self.assertEqual(R.shape_of("essay", False), "SHORT_ANSWER")
        self.assertEqual(R.shape_of("", True), "MCQ")

    def test_figure_boxes_become_page_fractions_and_junk_is_dropped(self):
        page = reading(
            1,
            question("1", "See the figure", figures=[
                {"box": [100, 200, 500, 600], "description": "A triangle"},
                {"box": [5, 5, 6, 6]},
                {"box": "nowhere"},
            ]),
        )
        [item] = page.items
        self.assertEqual(len(item.figures), 1)
        self.assertEqual(item.figures[0].box, (0.1, 0.2, 0.5, 0.6))

    def test_a_directions_heading_is_not_a_section(self):
        page = reading(1, {"kind": "section", "title": "DIRECTIONS", "note": "Choose the correct option."})
        self.assertIsInstance(page.items[0], R.ReadDirections)

    def test_eight_options_under_a_visually_impaired_version_are_four_and_four(self):
        page = reading(
            1,
            question("7", "Main question\n\nFor visually impaired candidates\nOther question", type="MCQ",
                     options=list("abcdefgh")),
        )
        [item] = page.items
        self.assertEqual(item.options, ["a", "b", "c", "d"])
        self.assertTrue(item.text.endswith("(A) e\n(B) f\n(C) g\n(D) h"))

    def test_the_page_request_carries_the_image_and_the_text_layer(self):
        messages = R.page_messages(image=b"\xff\xd8jpeg", text_layer="x" * 60, page=2, pages=5)
        text, image = messages[1]["content"]
        self.assertIn("Page 2 of 5", text["text"])
        self.assertIn("loses superscripts", text["text"])
        self.assertTrue(image["image_url"]["url"].startswith("data:image/jpeg;base64,"))


# ── Joining pages ───────────────────────────────────────────────────────


class AssemblyTests(SimpleTestCase):
    def test_a_question_continued_on_the_next_page_is_one_question(self):
        paper = A.assemble([
            reading(1, question("1", "First"), question("2", "Starts here", marks=3)),
            reading(2, question("", "and ends here", continues=True), question("3", "Next")),
        ])
        texts = [q.text for q in paper.questions()]
        self.assertEqual(texts, ["First", "Starts here\nand ends here", "Next"])

    def test_an_or_version_on_the_next_page_joins_its_question(self):
        paper = A.assemble([
            reading(1, question("34", "Version one", marks=5)),
            reading(2, question("34", "Version two", alternative=True)),
        ])
        [entry] = paper.sections[0].entries
        self.assertIsInstance(entry, A.OrGroup)
        self.assertEqual([q.marks for q in entry.alternatives], [5, 5])
        self.assertEqual(paper.total_marks(), 5)

    def test_lettered_numbers_make_an_or_pair_but_lower_case_parts_do_not(self):
        paper = A.assemble([reading(1, question("34(A)", "One"), question("34(B)", "Two"))])
        self.assertIsInstance(paper.sections[0].entries[0], A.OrGroup)
        paper = A.assemble([reading(1, question("5(a)", "One"), question("5(b)", "Two"))])
        self.assertEqual(len(paper.sections[0].entries), 2)

    def test_an_or_written_inside_one_question_is_split(self):
        paper = A.assemble([reading(1, question("21", "(A) Find the sum.\n\nOR\n\n(B) Find the term.", marks=2))])
        [entry] = paper.sections[0].entries
        self.assertEqual([q.text for q in entry.alternatives], ["Find the sum.", "Find the term."])

    def test_an_or_inside_a_case_study_sub_part_is_left_alone(self):
        text = "Passage.\n\n(i) One\n(ii) (A) Two\nOR\n(B) Three"
        paper = A.assemble([reading(1, question("36", text, type="CASE_STUDY"))])
        self.assertIsInstance(paper.sections[0].entries[0], A.Question)

    def test_a_visually_impaired_version_is_folded_back_not_offered_as_a_choice(self):
        paper = A.assemble([
            reading(1, question("7", "Main", type="MCQ", options=["1", "2"]),
                    question("7", "For Visually Impaired candidates\nOther", alternative=True,
                             type="MCQ", options=["3", "4"])),
        ])
        [entry] = paper.sections[0].entries
        self.assertIsInstance(entry, A.Question)
        self.assertIn("For Visually Impaired candidates\nOther\n(A) 3\n(B) 4", entry.text)

    def test_shared_directions_stay_in_place_and_lend_their_options(self):
        shared = ["Both true, R explains A", "Both true, R does not explain A", "A true, R false", "A false, R true"]
        paper = A.assemble([
            reading(1, {"kind": "section", "title": "SECTION A", "note": "1 mark each"},
                    question("18", "An MCQ", type="MCQ", options=["a", "b"]),
                    {"kind": "directions", "text": "Questions 19 and 20 are assertion–reason.", "options": shared}),
            reading(2, question("19", "Assertion (A): …\nReason (R): …", type="ASSERTION_REASON")),
        ])
        entries = paper.sections[0].entries
        self.assertIsInstance(entries[1], A.Directions)
        self.assertEqual(entries[2].options, [R.clean_option(o) for o in shared])

    def test_a_heading_repeated_at_the_top_of_a_page_does_not_start_a_new_section(self):
        paper = A.assemble([
            reading(1, {"kind": "section", "title": "SECTION A"}, question("1", "One")),
            reading(2, {"kind": "section", "title": "Section A"}, question("2", "Two")),
        ])
        self.assertEqual(len(paper.sections), 1)

    def test_marks_come_from_the_section_note_and_otherwise_are_flagged(self):
        paper = A.assemble([
            reading(1, {"kind": "section", "title": "SECTION B", "note": "5 questions of 2 marks each"},
                    question("21", "One"), question("22", "Two", marks=6)),
            reading(2, {"kind": "section", "title": "SECTION C"}, question("23", "Three")),
        ])
        marks = {q.number: (q.marks, q.marks_guessed) for q in paper.questions()}
        # "2 marks each" settles 22 too: its 6 was a sum across an OR.
        self.assertEqual(marks["21"], (2, False))
        self.assertEqual(marks["22"], (2, False))
        self.assertEqual(marks["23"], (1, True))

    def test_a_note_with_two_mark_values_only_fills_gaps(self):
        paper = A.assemble([
            reading(1, {"kind": "section", "title": "B", "note": "3 questions of 2 marks each and 1 of 4 marks"},
                    question("1", "One"), question("2", "Two", marks=4)),
        ])
        self.assertEqual([q.marks for q in paper.questions()], [2, 4])

    def test_warnings_name_missing_numbers_and_a_total_that_does_not_add_up(self):
        paper = A.assemble([
            reading(1, question("1", "a", marks=1), question("2", "b", marks=1),
                    question("4", "d", marks=1), paper={"max_marks": 10}),
        ])
        self.assertTrue(any("Question 3 was not found" in w for w in paper.warnings))
        self.assertTrue(any("add up to 3 marks, but the paper says 10" in w for w in paper.warnings))

    def test_paper_details_and_instructions_are_gathered_across_pages(self):
        paper = A.assemble([
            reading(1, paper={"title": "Science", "class": "X"}, instructions=["Read carefully."]),
            reading(2, question("1", "One"), paper={"title": "Ignored", "duration": "3 hours"},
                    instructions=["Read carefully.", "No calculators."]),
        ])
        self.assertEqual(paper.paper["title"], "Science")
        self.assertEqual(paper.paper["duration"], "3 hours")
        self.assertEqual(paper.instructions, ["Read carefully.", "No calculators."])


# ── Uploads ─────────────────────────────────────────────────────────────


def a_pdf(pages=1, figure=True):
    doc = fitz.open()
    for number in range(pages):
        page = doc.new_page(width=595, height=842)
        y = 72
        for line in range(8):
            page.insert_text((60, y), f"Question {number * 8 + line + 1}. Find the value of the expression.", fontsize=11)
            y += 20
        if figure:
            page.draw_rect(fitz.Rect(150, 300, 400, 500), color=(0, 0, 0), width=1.5)
            page.draw_line((150, 500), (400, 300), color=(0, 0, 0), width=1.5)
            page.insert_text((140, 515), "A", fontsize=10)
        page.insert_text((60, 600), "Another line of text below the figure.", fontsize=11)
    return doc.tobytes()


def a_docx(picture=True):
    import docx

    document = docx.Document()
    document.add_paragraph("SECTION A")
    document.add_paragraph("What is shown in the figure?", style="List Number")
    if picture:
        document.add_picture(io.BytesIO(png(200, 120)))
    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "Class"
    table.cell(0, 1).text = "Frequency"
    table.cell(1, 0).text = "0-10"
    table.cell(1, 1).text = "5"
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


class UploadTests(SimpleTestCase):
    def test_uploads_are_told_apart_by_their_bytes(self):
        self.assertEqual(D.sniff_upload(a_pdf()), "pdf")
        self.assertEqual(D.sniff_upload(a_docx()), "docx")
        self.assertEqual(D.sniff_upload(png()), "image/png")
        self.assertEqual(D.sniff_upload(b"GIF89a...."), "")

    def test_a_word_file_goes_alone(self):
        with self.assertRaisesMessage(PaperImportError, "on its own"):
            D.classify_uploads([("a.docx", a_docx()), ("b.pdf", a_pdf())])

    def test_an_old_doc_file_is_refused_with_a_way_forward(self):
        with self.assertRaisesMessage(PaperImportError, "saved as .docx"):
            D.classify_uploads([("old.doc", b"\xd0\xcf\x11\xe0" + b"\x00" * 100)])

    def test_too_many_pages_are_refused(self):
        with patch.object(D, "MAX_PAGES", 2):
            with self.assertRaisesMessage(PaperImportError, "more than 2 pages"):
                D.open_pages([("a.pdf", a_pdf(pages=3, figure=False))])

    def test_pdfs_and_photos_become_pages_in_the_order_given(self):
        source = D.open_pages([("a.pdf", a_pdf(pages=2)), ("photo.png", png(400, 560))])
        try:
            self.assertEqual([p.number for p in source.pages], [1, 2, 3])
            self.assertIn("Question 1.", source.pages[0].text)
            self.assertEqual(source.pages[2].text, "")
            self.assertTrue(source.pages[0].image.startswith(b"\xff\xd8"))
            crop = source.crop(1, (0.2, 0.3, 0.7, 0.65))
            self.assertTrue(crop.startswith(b"\x89PNG"))
        finally:
            source.close()

    def test_a_word_file_is_read_as_text_with_its_pictures_marked(self):
        source = D.read_docx(a_docx())
        text = "\n".join(source.chunks)
        self.assertIn("1. What is shown in the figure?", text)
        self.assertIn("[FIGURE 1]", text)
        self.assertIn("| Class | Frequency |", text)
        self.assertEqual(list(source.figures), [1])


# ── The whole import ────────────────────────────────────────────────────


class ImportServiceTests(SimpleTestCase):
    def setUp(self):
        self.storage = FakeStorage()
        for p in (
            patch.object(I, "default_storage", self.storage),
            patch.object(S, "_record_usage"),
        ):
            p.start()
            self.addCleanup(p.stop)

    def model(self, replies):
        stub = StubModel(replies)
        patcher = patch.object(R, "get_openai_client", return_value=stub.client())
        patcher.start()
        self.addCleanup(patcher.stop)
        return stub

    def test_a_pdf_becomes_sections_and_questions_with_its_figure_cropped_from_the_page(self):
        self.model({
            1: {"paper": {"title": "Unit Test", "max_marks": 3},
                "items": [
                    {"kind": "section", "title": "SECTION A", "note": ""},
                    question("1", "In the figure, find \\(x\\).", marks=2,
                             figures=[{"box": [100, 300, 900, 650], "description": "A square with a diagonal"}]),
                    question("2", "Pick one", type="MCQ", options=["(A) 1", "(B) \\frac{1}{2}"], marks=1),
                ]},
        })
        result = S.import_paper(user=SimpleNamespace(id="u1"), files=[("paper.pdf", a_pdf())])

        self.assertEqual(result["source"], "pages")
        self.assertEqual(result["stats"], {"pages": 1, "questions": 2, "figures": 1, "totalMarks": 3})
        [section] = result["sections"]
        self.assertEqual(section["title"], "SECTION A")
        first = section["entries"][0]["question"]
        [figure] = first["figures"]
        self.assertTrue(figure["url"].startswith("/media/user_images/u1/"))
        self.assertFalse(figure["check"])
        # The drawing is x 150–400, y 300–500 on a 595×842 page.
        box = figure["box"]
        self.assertAlmostEqual(box[0], 150 / 595, delta=0.03)
        self.assertAlmostEqual(box[2], 400 / 595, delta=0.03)
        self.assertAlmostEqual(box[1], 300 / 842, delta=0.03)
        self.assertGreaterEqual(box[3], 515 / 842 - 0.01)  # the "A" label under it is kept
        self.assertEqual(section["entries"][1]["question"]["options"], ["1", "\\(\\frac{1}{2}\\)"])
        self.assertTrue(result["pages"][0]["image"].startswith("data:image/jpeg;base64,"))
        self.assertEqual(len(self.storage.files), 1)

    def test_one_unreadable_page_is_reported_and_the_rest_imported(self):
        self.model({
            1: {"items": [question("1", "One", marks=1)]},
            2: PaperImportProviderError("boom"),
        })
        result = S.import_paper(user=SimpleNamespace(id="u1"), files=[("p.pdf", a_pdf(pages=2, figure=False))])
        self.assertEqual(result["stats"]["questions"], 1)
        self.assertTrue(any("Page 2 could not be read" in w for w in result["warnings"]))

    def test_every_page_failing_is_a_provider_error(self):
        self.model({1: RuntimeError("down")})
        with self.assertRaises(PaperImportProviderError):
            S.import_paper(user=SimpleNamespace(id="u1"), files=[("p.pdf", a_pdf(figure=False))])

    def test_a_paper_with_no_questions_is_refused(self):
        self.model({1: {"items": []}})
        with self.assertRaisesMessage(PaperImportError, "No questions were found"):
            S.import_paper(user=SimpleNamespace(id="u1"), files=[("p.pdf", a_pdf(figure=False))])

    def test_a_word_file_keeps_its_embedded_picture_as_it_is(self):
        stub = self.model({
            1: {"items": [
                {"kind": "section", "title": "SECTION A"},
                question("1", "What is shown in the figure?", figures=[{"ref": 1}]),
            ]},
        })
        result = S.import_paper(user=SimpleNamespace(id="u1"), files=[("p.docx", a_docx())])
        self.assertEqual(result["source"], "docx")
        self.assertEqual(result["pages"], [])
        [figure] = result["sections"][0]["entries"][0]["question"]["figures"]
        self.assertIsNone(figure["box"])
        self.assertIn("[FIGURE 1]", stub.calls[0]["messages"][1]["content"])
        [saved] = self.storage.files.values()
        self.assertEqual(saved, png(200, 120))
