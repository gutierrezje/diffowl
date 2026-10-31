#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools==4.62.1", "brotli==1.2.0"]
# ///
"""Subset the landing page's web fonts into docs/fonts/ and wire them into docs/index.html.

Run by hand and commit the output; nothing in the build calls this:

    uv run scripts/subset-fonts.py

Rerun when any of these change in docs/index.html:
- a non-ASCII Latin-1 or Latin Extended-A character is added (it belongs in the core files, or the
  page starts downloading an extended file; the script reports this and moves it for you)
- a font weight outside the ones in FACES, or an OpenType feature outside KEPT_FEATURES, is used
- SOURCE_COMMIT or a source hash is bumped to take a new font release

The same content and sources produce byte-identical output, so a rerun with nothing to do leaves
`git status` clean.
"""

import hashlib
import re
import sys
import tempfile
import urllib.request
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

REPO = Path(__file__).resolve().parent.parent
PAGE = REPO / "docs" / "index.html"
OUT = REPO / "docs" / "fonts"
BLOCK = re.compile(r"(<!-- fonts:start .*?-->\n).*?\s*<!-- fonts:end -->", re.S)

# google/fonts at this commit holds the releases fonts.gstatic.com served when this page moved off
# it: Inter 4.001 and Space Mono 1.003, with identical outlines and advances for every served glyph.
SOURCE_COMMIT = "6c1dbe27dcf7d817d4b62cec033ba77fa8e2a5ec"
SOURCE_HASHES = {
    "ofl/inter/Inter[opsz,wght].ttf": "29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031",
    "ofl/inter/OFL.txt": "5b9321a4298cfeb6b34354164a1c3afc3db114569984c502b9b35d988fd58c57",
    "ofl/spacemono/SpaceMono-Regular.ttf": "95837e182baeeada83368f7748db28357f0a1b75c6b84ff7065b5edf933c8e18",
    "ofl/spacemono/SpaceMono-Bold.ttf": "405e73d41afb7e5906efce206a326af5c956f38e255f35421c260e861e599c59",
    "ofl/spacemono/OFL.txt": "8e4ee42b2553e1e01504e61cb0d46d148cd8c9e5eacaa3622a7df2d4f2955b9f",
}


@dataclass(frozen=True)
class Face:
    slug: str
    family: str
    css_weight: str
    source: str
    license: str
    # opsz stays pinned at 14 because that is what Google served for this request. Leaving the axis
    # in would let font-optical-sizing:auto redraw every large heading in Inter Display.
    # wght stops at 900 although the CSS only asks for 400-700: cutting the top of the range rescales
    # every delta and the rounding moves glyph edges. Cutting the bottom changes no delta at all.
    axes: tuple[tuple[str, object], ...] = ()
    # head bounding box (xMin, yMin, xMax, yMax) for the core file. CoreText reads it and antialiases
    # differently at 1x when it changes, so Inter keeps the box of the file Google served.
    core_bbox: tuple[int, int, int, int] | None = None


FACES = (
    Face(
        "inter",
        "Inter",
        "400 700",
        "ofl/inter/Inter[opsz,wght].ttf",
        "ofl/inter/OFL.txt",
        (("opsz", 14), ("wght", (400, 900))),
        (-400, -480, 5290, 2263),
    ),
    Face(
        "space-mono-400",
        "Space Mono",
        "400",
        "ofl/spacemono/SpaceMono-Regular.ttf",
        "ofl/spacemono/OFL.txt",
    ),
    Face(
        "space-mono-700",
        "Space Mono",
        "700",
        "ofl/spacemono/SpaceMono-Bold.ttf",
        "ofl/spacemono/OFL.txt",
    ),
)

ASCII = set(range(0x20, 0x7F))
COMMON_PUNCTUATION = {0xA0, 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2026}
LATIN = set(range(0xA0, 0x100)) | set(range(0x100, 0x180))
# CoreText antialiases a font differently at 1x when it has no "X", so every file carries one. The
# extended files leave it out of their unicode-range: it is there for macOS, not for text.
MACOS_RENDERING_ANCHOR = ord("X")

# Features browsers apply with no CSS asking for them, among those these fonts define. The page sets
# no font-feature-settings or font-variant-*, so every other feature is dead weight. `calt` must stay:
# it reshapes sequences like "->" and "12:30" in Inter, and removing it visibly changes this page in
# Firefox.
KEPT_FEATURES = ["calt", "ccmp", "kern", "mark", "mkmk"]
# Copyright, names, version and the license pointers. The OFL requires the copyright notice.
KEPT_NAME_IDS = [0, 1, 2, 3, 4, 5, 6, 13, 14]
HINTING_TABLES = ("fpgm", "prep", "cvt ", "cvar", "hdmx", "VDMX")


def main() -> None:
    page = PAGE.read_text(encoding="utf-8")
    page_chars = {ord(c) for c in page if ord(c) > 0x7E}
    # Everything the page already uses goes in core: a browser cannot kern across two font files, so
    # a used character in the extended file would both add a download and shift its neighbours.
    used_latin = page_chars & LATIN
    core_chars = ASCII | COMMON_PUNCTUATION | used_latin
    extended_chars = LATIN - core_chars

    sources = fetch_sources()
    OUT.mkdir(parents=True, exist_ok=True)
    for stale in OUT.glob("*.woff2"):
        stale.unlink()

    font_faces = []
    preloads = []
    for face in FACES:
        for tier, chars in (("core", core_chars), ("extended", extended_chars)):
            path = OUT / f"{face.slug}-{tier}.woff2"
            bbox = face.core_bbox if tier == "core" else None
            ranges = build(face, sources[face.source], chars, bbox, path)
            if tier == "core":
                preloads.append(path.name)
            font_faces.append(render_face(face, path.name, ranges))
            print(f"{path.relative_to(REPO)}: {path.stat().st_size} bytes, {ranges}")

    for face in FACES:
        check_license(sources[face.license], face.family)
        slug = face.family.replace(" ", "")
        (OUT / f"OFL-{slug}.txt").write_bytes(sources[face.license])

    block = render_block(preloads, font_faces)
    page, replaced = BLOCK.subn(lambda m: f"{m[1]}{block}\n    <!-- fonts:end -->", page)
    if replaced != 1:
        sys.exit("docs/index.html: expected exactly one fonts:start/fonts:end block")
    PAGE.write_text(page, encoding="utf-8")

    # These render in a system font today because no served file claims them. Adding them to a file
    # would change how they look, so they stay out even though upstream Inter has glyphs for some.
    print("system font (not in any file):", " ".join(sorted(chr(c) for c in page_chars - LATIN - COMMON_PUNCTUATION)))
    print("page characters added to core:", " ".join(sorted(chr(c) for c in used_latin - COMMON_PUNCTUATION)))


def build(face: Face, source: bytes, chars: set[int], bbox: tuple[int, int, int, int] | None, path: Path) -> str:
    # recalcBBoxes=False keeps the source's head bounding box: see Face.core_bbox.
    font = TTFont(BytesIO(source), recalcBBoxes=False, recalcTimestamp=False)

    options = subset.Options()
    options.layout_features = KEPT_FEATURES
    options.name_IDs = KEPT_NAME_IDS
    options.hinting = False
    # post format 3 (no names) is the usual saving, but it changes 1x glyph rendering on macOS.
    options.glyph_names = True
    options.legacy_cmap = False
    options.symbol_cmap = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=chars | {MACOS_RENDERING_ANCHOR})
    subsetter.subset(font)

    if face.axes:
        font = instancer.instantiateVariableFont(font, dict(face.axes))
        # Named instances only feed OS font menus; web fonts are selected by CSS weight. STAT looks
        # just as droppable but is not: without it Safari ignores wght and draws everything Regular.
        font["fvar"].instances = []

    if bbox:
        head = font["head"]
        head.xMin, head.yMin, head.xMax, head.yMax = bbox

    font.flavor = "woff2"
    font.save(path)

    return check_output(face, path, chars)


def check_output(face: Face, path: Path, chars: set[int]) -> str:
    """Re-read the file from disk, since a font tool can silently drop what was asked for."""
    font = TTFont(path)
    cmap = set(font.getBestCmap())
    problems = []
    if cmap - chars - {MACOS_RENDERING_ANCHOR}:
        problems.append(f"unrequested characters {sorted(cmap - chars)}")
    missing_ascii = (chars & ASCII) - cmap
    if missing_ascii:
        problems.append(f"missing ASCII {sorted(missing_ascii)}")
    hinting = [table for table in HINTING_TABLES if table in font]
    if hinting:
        problems.append(f"hinting tables left: {hinting}")
    for table in ("GSUB", "GPOS"):
        if table in font and font[table].table.FeatureList:
            tags = {record.FeatureTag for record in font[table].table.FeatureList.FeatureRecord}
            if tags - set(KEPT_FEATURES):
                problems.append(f"{table} kept {sorted(tags - set(KEPT_FEATURES))}")
    if "fvar" in font:
        axes = {a.axisTag: (a.minValue, a.defaultValue, a.maxValue) for a in font["fvar"].axes}
        if axes != {"wght": (400, 400, 900)}:
            problems.append(f"unexpected axes {axes}")
        if "STAT" not in font:
            problems.append("variable font lost STAT, which Safari needs to apply wght")
    elif face.axes:
        problems.append("lost its fvar table")
    if problems:
        sys.exit(f"{path.name}: " + "; ".join(problems))
    return unicode_range(cmap & chars)


def unicode_range(codepoints: set[int]) -> str:
    """Build a range from the file's cmap, so CSS can never promise a glyph the file lacks."""
    ranges = []
    for cp in sorted(codepoints):
        if ranges and ranges[-1][1] == cp - 1:
            ranges[-1][1] = cp
        else:
            ranges.append([cp, cp])
    return ", ".join(f"U+{a:X}" if a == b else f"U+{a:X}-{b:X}" for a, b in ranges)


def render_face(face: Face, filename: str, ranges: str) -> str:
    return (
        "      @font-face {\n"
        f'        font-family: "{face.family}";\n'
        "        font-style: normal;\n"
        f"        font-weight: {face.css_weight};\n"
        "        font-display: swap;\n"
        f'        src: url("fonts/{filename}") format("woff2");\n'
        f"        unicode-range: {ranges};\n"
        "      }"
    )


def render_block(preloads: list[str], font_faces: list[str]) -> str:
    links = "\n".join(
        f'    <link rel="preload" href="fonts/{name}" as="font" type="font/woff2" crossorigin />'
        for name in preloads
    )
    return links + "\n    <style>\n" + "\n".join(font_faces) + "\n    </style>"


def check_license(text: bytes, family: str) -> None:
    # A Reserved Font Name would oblige this script to rename the subset internally. Neither font
    # declares one today; fail loudly if a future source does, rather than ship a licence violation.
    if re.search(rb"with Reserved Font Name", text, re.I):
        sys.exit(f"{family} declares a Reserved Font Name: rename it in the subset before shipping")


def fetch_sources() -> dict[str, bytes]:
    cache = Path(tempfile.gettempdir()) / f"diffowl-font-sources-{SOURCE_COMMIT[:12]}"
    cache.mkdir(exist_ok=True)
    sources = {}
    for name, expected in SOURCE_HASHES.items():
        cached = cache / hashlib.sha256(name.encode()).hexdigest()
        if not cached.exists():
            quoted = name.replace("[", "%5B").replace("]", "%5D")
            url = f"https://raw.githubusercontent.com/google/fonts/{SOURCE_COMMIT}/{quoted}"
            with urllib.request.urlopen(url) as response:
                cached.write_bytes(response.read())
        data = cached.read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        if actual != expected:
            cached.unlink()
            sys.exit(f"{name}: expected sha256 {expected}, got {actual}")
        sources[name] = data
    return sources


if __name__ == "__main__":
    main()
