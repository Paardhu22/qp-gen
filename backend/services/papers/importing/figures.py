"""Finding the pictures on a page of an imported paper.

The model that reads a page says which questions carry a picture and roughly
where it is. "Roughly" is the whole problem: measured against the true image
boxes of a CBSE sample paper, its boxes overlapped the figure by 15–60%, and
now and then missed it entirely. Cropped as given, a figure arrives with half
the question text above it, or with its own labels cut off.

So the model's box is a pointer, never the crop. The crop comes from the page:

1. The page is rendered in grey and its ink found with a local threshold, so a
   phone photo with a shadow across it reads the same as a clean PDF.
2. Ink is grouped into connected regions on a coarse grid. Text breaks into
   word-sized regions about one line high; a diagram, graph or photo is one
   region several lines high. Those big regions are the figure candidates.
3. Each of the model's boxes takes the candidates it covers (or, when it covers
   none, the candidate nearest to it), plus the small regions hugging them —
   the "A", "B", "30°" labels written around a drawing.

A box that finds no candidate at all is used as the model gave it, and says so
(``how == "model"``), so the preview can ask the teacher to check that crop.

Everything here works in fractions of the page (0–1, from the top-left), so it
does not care what resolution the page was analysed at or will be cropped at.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from statistics import median
from typing import Iterable, List, Optional, Sequence, Tuple

import numpy as np

#: (x0, y0, x1, y1) as fractions of the page's width and height.
Box = Tuple[float, float, float, float]

#: Side of one grid cell, in pixels of the analysed render. Pooling ink into
#: cells joins the hairline gaps inside a glyph or a drawn line without joining
#: one text line to the next.
CELL_PX = 3
#: A region at least this many text lines tall AND wide is a figure candidate.
FIGURE_MIN_LINES = 2.6
#: How far around a figure a label can sit and still belong to it, in lines.
LABEL_REACH_LINES = 1.0
#: A label is short: no wider than this many line heights.
LABEL_MAX_WIDTH_LINES = 4.0
#: Breathing room added around the final crop, in lines.
PAD_LINES = 0.4
#: Used when a page has too little text to measure its lines.
DEFAULT_LINE_HEIGHT = 0.015


@dataclass(frozen=True)
class PageInk:
    """The connected ink regions of one page, and how tall its text lines are."""

    regions: Tuple[Box, ...]
    line_height: float


@dataclass(frozen=True)
class LocatedFigure:
    box: Box
    #: "detected" — snapped to ink on the page; "model" — the model's own box.
    how: str


# ── Geometry ────────────────────────────────────────────────────────────


def area(box: Box) -> float:
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def intersection(a: Box, b: Box) -> float:
    return area((max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])))


def iou(a: Box, b: Box) -> float:
    inter = intersection(a, b)
    union = area(a) + area(b) - inter
    return inter / union if union > 0 else 0.0


def union(boxes: Iterable[Box]) -> Box:
    boxes = list(boxes)
    return (
        min(b[0] for b in boxes),
        min(b[1] for b in boxes),
        max(b[2] for b in boxes),
        max(b[3] for b in boxes),
    )


def expand(box: Box, dx: float, dy: Optional[float] = None) -> Box:
    dy = dx if dy is None else dy
    return clamp((box[0] - dx, box[1] - dy, box[2] + dx, box[3] + dy))


def clamp(box: Box) -> Box:
    x0, y0, x1, y1 = (min(1.0, max(0.0, float(v))) for v in box)
    return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))


def _centre(box: Box) -> Tuple[float, float]:
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def _distance(a: Box, b: Box) -> float:
    (ax, ay), (bx, by) = _centre(a), _centre(b)
    return ((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5


# ── Reading the ink ─────────────────────────────────────────────────────


def ink_mask(gray: np.ndarray) -> np.ndarray:
    """Which pixels are ink, by a threshold that follows the local background.

    A fixed threshold fails on a photo: the shaded corner of a page is darker
    than the ink on its bright middle. Comparing each pixel with the mean of its
    neighbourhood does not care how bright the paper is. The inside of a large
    filled shape is lost this way, but its outline is not, and the outline is
    all a bounding box needs.
    """
    gray = gray.astype(np.float32)
    height, width = gray.shape
    window = max(15, (max(height, width) // 40) | 1)
    half = window // 2
    padded = np.pad(gray, half + 1, mode="edge")
    integral = padded.cumsum(axis=0).cumsum(axis=1)
    top, left = 0, 0
    bottom, right = window, window
    local_sum = (
        integral[bottom : bottom + height, right : right + width]
        - integral[top : top + height, right : right + width]
        - integral[bottom : bottom + height, left : left + width]
        + integral[top : top + height, left : left + width]
    )
    local_mean = local_sum / float(window * window)
    return (gray < 220) & (gray < local_mean - np.maximum(20.0, 0.12 * local_mean))


def _cells(mask: np.ndarray) -> np.ndarray:
    height, width = mask.shape
    rows, cols = height // CELL_PX, width // CELL_PX
    if rows == 0 or cols == 0:
        return np.zeros((0, 0), dtype=bool)
    trimmed = mask[: rows * CELL_PX, : cols * CELL_PX]
    # Two inked pixels make an inked cell: a hairline crossing the cell has
    # three, a speck of camera noise has one.
    counts = trimmed.reshape(rows, CELL_PX, cols, CELL_PX).sum(axis=(1, 3))
    cells = counts >= 2
    # Join neighbours along a line (letters into words) but never across lines:
    # vertical joining would weld a paragraph into one "figure".
    joined = cells.copy()
    joined[:, 1:] |= cells[:, :-1]
    joined[:, :-1] |= cells[:, 1:]
    return joined


def _components(cells: np.ndarray) -> List[Tuple[int, int, int, int]]:
    """Bounding boxes, in cells, of the 8-connected regions of ``cells``."""
    rows, cols = cells.shape
    seen = np.zeros_like(cells)
    boxes: List[Tuple[int, int, int, int]] = []
    starts = np.argwhere(cells)
    for r0, c0 in starts:
        if seen[r0, c0]:
            continue
        seen[r0, c0] = True
        queue = deque([(r0, c0)])
        top, left, bottom, right = r0, c0, r0, c0
        while queue:
            r, c = queue.popleft()
            if r < top:
                top = r
            elif r > bottom:
                bottom = r
            if c < left:
                left = c
            elif c > right:
                right = c
            for nr in (r - 1, r, r + 1):
                if nr < 0 or nr >= rows:
                    continue
                for nc in (c - 1, c, c + 1):
                    if 0 <= nc < cols and cells[nr, nc] and not seen[nr, nc]:
                        seen[nr, nc] = True
                        queue.append((nr, nc))
        boxes.append((int(left), int(top), int(right) + 1, int(bottom) + 1))
    return boxes


def analyse_ink(gray: np.ndarray) -> PageInk:
    """The ink regions of a page rendered in grey (a 2-D uint8 array)."""
    cells = _cells(ink_mask(gray))
    if cells.size == 0:
        return PageInk(regions=(), line_height=DEFAULT_LINE_HEIGHT)
    rows, cols = cells.shape
    # A region one cell high and wide is a speck: a full stop or noise.
    regions = tuple(
        (left / cols, top / rows, right / cols, bottom / rows)
        for left, top, right, bottom in _components(cells)
        if right - left > 1 or bottom - top > 1
    )
    # A text line is the commonest region height; anything taller than a few
    # percent of the page is a drawing, a table or a frame and must not vote.
    heights = [b[3] - b[1] for b in regions if 0 < b[3] - b[1] < 0.05 and b[2] - b[0] < 0.6]
    line_height = median(heights) if len(heights) >= 5 else DEFAULT_LINE_HEIGHT
    return PageInk(regions=regions, line_height=max(line_height, 0.004))


def figure_candidates(ink: PageInk) -> List[Box]:
    """The regions too big to be text, less the ones that frame the page.

    A table drawn with rules is a candidate too: it is told apart from a figure
    by the model, which never points at a table, not here.
    """
    minimum = FIGURE_MIN_LINES * ink.line_height
    edge = 0.008
    candidates = []
    for box in ink.regions:
        width, height = box[2] - box[0], box[3] - box[1]
        if width < minimum or height < minimum:
            continue
        # The grid of a paper laid out as one big table, or a page border.
        if width > 0.85 and height > 0.25:
            continue
        # The dark desk around a photographed sheet touches the edge; a figure
        # printed on the sheet does not.
        touches = sum(
            (box[0] <= edge, box[1] <= edge, box[2] >= 1 - edge, box[3] >= 1 - edge)
        )
        if touches >= 1 and area(box) > 0.05:
            continue
        candidates.append(box)
    return candidates


# ── Matching the model's boxes to the page ──────────────────────────────


def _continues_a_line(region: Box, zone: Box, ink: PageInk) -> bool:
    """Is ``region`` a word in a line of text that runs on outside ``zone``?

    The last word of a line set beside a figure sits as close to it as a label
    does. What gives it away is its neighbour: another word on the same line,
    a space away, outside the figure's reach. A vertex label has none.
    """
    gap = 1.5 * ink.line_height
    height = region[3] - region[1]
    for other in ink.regions:
        if other is region or intersection(other, zone) > 0:
            continue
        overlap = min(region[3], other[3]) - max(region[1], other[1])
        if overlap < 0.5 * min(height, other[3] - other[1]):
            continue
        apart = max(other[0] - region[2], region[0] - other[2])
        if apart < gap:
            return True
    return False


def _labels_around(figure: Box, ink: PageInk) -> Box:
    """``figure`` grown to take in the short labels written around it."""
    reach = LABEL_REACH_LINES * ink.line_height
    zone = expand(figure, reach)
    widest = LABEL_MAX_WIDTH_LINES * ink.line_height
    tallest = 2 * ink.line_height
    labels = [
        region
        for region in ink.regions
        if intersection(zone, region) > 0
        and region[2] - region[0] <= widest
        and region[3] - region[1] <= tallest
        and not _continues_a_line(region, zone, ink)
    ]
    return union([figure, *labels]) if labels else figure


def locate_figures(
    model_boxes: Sequence[Box],
    ink: PageInk,
    *,
    known: Sequence[Box] = (),
) -> List[LocatedFigure]:
    """Where each of the model's figures really is on the page, in order.

    ``known`` are boxes the document itself vouches for — the placed images of a
    digital PDF — and join the candidates found in the ink.

    A box takes the candidates it covers; failing that, the one it overlaps
    most; failing that, the nearest one close by. A box still unmatched after
    every box has had its turn takes the nearest candidate nobody claimed, even
    from further away: a page the model says has one picture, and that has one
    picture-sized region, has that picture wherever the model thought it was.
    """
    candidates = [c for c in (*known, *figure_candidates(ink)) if area(c) > 0]
    pad = PAD_LINES * ink.line_height
    pointers = [clamp(raw) for raw in model_boxes]
    chosen: List[Optional[Box]] = []
    claimed: set = set()
    for pointer in pointers:
        if area(pointer) <= 0:
            chosen.append(None)
            continue
        zone = expand(pointer, 0.03)
        covered = [i for i, c in enumerate(candidates) if intersection(c, zone) >= 0.6 * area(c)]
        if not covered and candidates:
            best = max(range(len(candidates)), key=lambda i: iou(candidates[i], pointer))
            if iou(candidates[best], pointer) > 0:
                covered = [best]
            else:
                nearest = min(range(len(candidates)), key=lambda i: _distance(candidates[i], pointer))
                if _distance(candidates[nearest], pointer) <= 0.25:
                    covered = [nearest]
        claimed.update(covered)
        chosen.append(union(candidates[i] for i in covered) if covered else None)

    for index, pointer in enumerate(pointers):
        if chosen[index] is not None or area(pointer) <= 0:
            continue
        free = [i for i in range(len(candidates)) if i not in claimed]
        if not free:
            continue
        nearest = min(free, key=lambda i: _distance(candidates[i], pointer))
        if _distance(candidates[nearest], pointer) <= 0.5:
            claimed.add(nearest)
            chosen[index] = candidates[nearest]

    located: List[LocatedFigure] = []
    for pointer, box in zip(pointers, chosen):
        if area(pointer) <= 0:
            continue
        if box is None:
            located.append(LocatedFigure(box=expand(pointer, 0.01), how="model"))
        else:
            located.append(LocatedFigure(box=expand(_labels_around(box, ink), pad), how="detected"))
    return located
