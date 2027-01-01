#!/usr/bin/env python3
"""Build FinalCap PPO Treatment B assets (next test after testone).

Treatment B is ONE variable: the opening three screenshots go full-bleed.
The real capture fills the frame edge to edge (no floating card, no black
margins) under one oversized headline and one amber sub-line per frame.
Design tokens are the live set's (dark gradient #0B0B0C to #16161A, Inter
ExtraBold/Bold headline, amber #FFC448 accent); only the presentation
scale changes. Every phone visual is a real app capture taken from the
committed store frames / device captures in docs/asc/screenshots/en-US/;
no UI is drawn or fabricated.

Writes into this script's own directory (testtwo-treatment-b/).
"""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
ENUS = REPO / "docs/asc/screenshots/en-US"
OUT = HERE
OUT.mkdir(parents=True, exist_ok=True)

VARFONT = "/tmp/inter/inter-var.ttf"
FALLBACK = REPO / "scripts/asc/fonts/Inter-Bold.ttf"

INK = (245, 245, 247)
ACCENT = (255, 196, 72)
MUTED = (164, 164, 170)
BG_TOP = (0x0B, 0x0B, 0x0C)
BG_BOTTOM = (0x16, 0x16, 0x1A)

W, H = 1320, 2868


def font(size: int, weight: int = 800) -> ImageFont.FreeTypeFont:
    try:
        f = ImageFont.truetype(VARFONT, size)
        f.set_variation_by_axes([14, weight])
        return f
    except Exception:
        return ImageFont.truetype(str(FALLBACK), size)


def gradient(size):
    w, h = size
    col = Image.new("RGB", (1, h))
    px = col.load()
    for y in range(h):
        t = y / (h - 1)
        px[0, y] = tuple(round(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM))
    return col.resize((w, h), Image.NEAREST)


def split_balanced(caption):
    words = caption.split()
    if len(words) < 2:
        return [caption]
    best = None
    for i in range(1, len(words)):
        a, b = " ".join(words[:i]), " ".join(words[i:])
        score = (abs(len(a) - len(b)), len(a) > len(b))
        if best is None or score < best[0]:
            best = (score, [a, b])
    return best[1]


# Capture window inside the committed composed frames (same geometry as
# build_treatment_a.py / compose_screenshots.py).
CAP_BOX = (138, 501, 138 + 1043, 501 + 2267)


def extract_capture(composed_name: str) -> Image.Image:
    im = Image.open(ENUS / composed_name).convert("RGB")
    return im.crop(CAP_BOX)


HEADLINE_PX = 124          # vs ~86 px in the composed set: the bold step
SUB_PX = 62
TOP_MARGIN = 128
LINE_HEIGHT = 1.14
SUB_GAP = 44
CAP_GAP = 58               # gap between sub-line block and capture top


def compose_full_bleed(capture: Image.Image, headline: str, sub: str) -> Image.Image:
    canvas = gradient((W, H)).convert("RGBA")
    draw = ImageDraw.Draw(canvas)
    lines = split_balanced(headline)
    max_text_w = W * 0.88
    px = HEADLINE_PX
    while True:
        fnt = font(px, 800)
        if max(fnt.getlength(line) for line in lines) <= max_text_w:
            break
        px -= 2
        if px < 60:
            sys.exit(f"headline {headline!r} does not fit")
    line_h = round(px * LINE_HEIGHT)
    ascent, descent = fnt.getmetrics()
    first_baseline = TOP_MARGIN + (line_h + ascent - descent) // 2
    for i, line in enumerate(lines):
        draw.text((W / 2, first_baseline + i * line_h), line, font=fnt, fill=INK, anchor="ms")
    headline_bottom = TOP_MARGIN + line_h * len(lines)
    sf = font(SUB_PX, 600)
    draw.text((W / 2, headline_bottom + SUB_GAP), sub, font=sf, fill=ACCENT, anchor="ma")

    cap_top = headline_bottom + SUB_GAP + round(SUB_PX * 1.35) + CAP_GAP
    # cover: scale capture to full width, anchor its top, bleed off the bottom
    scale = W / capture.width
    sw, sh = W, round(capture.height * scale)
    shot = capture.resize((sw, sh), Image.LANCZOS).convert("RGBA")
    canvas.alpha_composite(shot, (0, cap_top))
    return canvas.convert("RGB")


def main():
    frames = [
        ("iphone-01-say-it-done.png",
         extract_capture("iphone-69-02-chat-the-edit.png"),
         "Say it. Done.", "Video editing in plain words"),
        ("iphone-02-see-it-first.png",
         extract_capture("iphone-69-05-see-it-first.png"),
         "See it before you keep it", "Original vs. edited, side by side"),
        ("iphone-03-captions-translated.png",
         Image.open(ENUS / "iphone-69-03-captions.png").convert("RGB"),
         "Captions, translated", "From what's said in the video"),
    ]
    for name, cap, headline, sub in frames:
        compose_full_bleed(cap, headline, sub).save(OUT / name, "PNG", optimize=True)
        print("built", name)
    build_contact_sheet()


def build_contact_sheet():
    rows_spec = [
        ("BASELINE (ORIGINAL) FIRST THREE",
         [("iphone-69-01-timeline.png", ENUS, "01 - Timeline (no headline)"),
          ("iphone-69-02-chat-the-edit.png", ENUS, "02 - Chat the edit"),
          ("iphone-69-03-captions.png", ENUS, "03 - Captions (no headline)")]),
        ("TREATMENT B FIRST THREE",
         [("iphone-01-say-it-done.png", OUT, "B1 - Say it. Done."),
          ("iphone-02-see-it-first.png", OUT, "B2 - See it first"),
          ("iphone-03-captions-translated.png", OUT, "B3 - Captions, translated")]),
    ]
    fh = 1150
    fw = round(W * fh / H)
    gap = 40
    label_h = 58
    row_label_h = 72
    lf = font(36, 600)
    rf = font(44, 800)
    total_w = 3 * fw + 2 * gap
    total_h = gap + sum(row_label_h + fh + label_h + gap for _ in rows_spec)
    sheet = gradient((total_w + 2 * gap, total_h)).convert("RGBA")
    draw = ImageDraw.Draw(sheet)
    y = gap
    for row_label, items in rows_spec:
        draw.text((gap, y + 8), row_label, font=rf, fill=INK, anchor="la")
        y += row_label_h
        x = gap
        for name, folder, label in items:
            im = Image.open(folder / name).convert("RGB").resize((fw, fh), Image.LANCZOS)
            sheet.alpha_composite(im.convert("RGBA"), (x, y))
            draw.text((x + fw / 2, y + fh + 8), label, font=lf, fill=MUTED, anchor="ma")
            x += fw + gap
        y += fh + label_h + gap
    sheet.convert("RGB").save(OUT / "contact-sheet.png", "PNG", optimize=True)
    print("contact-sheet.png", sheet.size)


if __name__ == "__main__":
    main()
