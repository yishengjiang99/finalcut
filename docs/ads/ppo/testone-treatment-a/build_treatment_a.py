#!/usr/bin/env python3
"""Build FinalCap PPO Treatment A assets into ~/workspace/finalcap-ppo/out/.

Design system = the live set's (scripts/asc/compose_screenshots.py geometry,
Inter ExtraBold headline, dark gradient bg). All phone visuals are real app
captures taken from the committed store frames / device captures in
docs/asc/screenshots/en-US/ -- no UI is drawn or fabricated.
"""
from __future__ import annotations

import math
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
ENUS = ROOT / "docs/asc/screenshots/en-US"
OUT = ROOT / "out"
OUT.mkdir(parents=True, exist_ok=True)

VARFONT = "/tmp/inter/inter-var.ttf"
FALLBACK = ROOT / "scripts/asc/fonts/Inter-Bold.ttf"
ICON_SRC = ROOT.parent / "finalcap-paste-image/ios/FinalCut/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"

INK = (245, 245, 247)
ACCENT = (255, 196, 72)
MUTED = (164, 164, 170)
BG_TOP = (0x0B, 0x0B, 0x0C)
BG_BOTTOM = (0x16, 0x16, 0x1A)
BORDER = (0x2A, 0x2A, 0x30)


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


SS = 4


def rounded_mask(size, radius):
    w, h = size
    big = Image.new("L", (w * SS, h * SS), 0)
    ImageDraw.Draw(big).rounded_rectangle((0, 0, w * SS - 1, h * SS - 1), radius=radius * SS, fill=255)
    return big.resize((w, h), Image.LANCZOS)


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


# --- compose_screenshots.py geometry, verbatim layout constants ---
FONT_K = 0.0442
LINE_HEIGHT = 1.16
TOP_MARGIN = 0.07
GAP = 0.035
BOTTOM_MARGIN = 0.035
SIDE_MARGIN = 0.08
CORNER = 0.05
BORDER_PX = 2


def compose_frame(raw: Image.Image, caption: str, sub: str | None = None,
                  size=(1320, 2868)) -> Image.Image:
    W, H = size
    canvas = gradient(size).convert("RGBA")
    font_px = round(FONT_K * math.sqrt(W * H))
    max_text_w = W * (1 - 2 * SIDE_MARGIN)
    lines = split_balanced(caption)
    while True:
        fnt = font(font_px, 800)
        widths = [fnt.getlength(line) for line in lines]
        if max(widths) <= max_text_w:
            break
        font_px -= 2
        if font_px < 40:
            sys.exit(f"caption {caption!r} does not fit")
    line_h = round(font_px * LINE_HEIGHT)
    ascent, descent = fnt.getmetrics()
    top = round(H * TOP_MARGIN)
    draw = ImageDraw.Draw(canvas)
    block_h = line_h * 2
    first_baseline = top + (line_h + ascent - descent) // 2
    if len(lines) == 1:
        first_baseline += line_h // 2
    for i, line in enumerate(lines):
        draw.text((W / 2, first_baseline + i * line_h), line, font=fnt, fill=INK, anchor="ms")
    if sub:
        sf = font(round(font_px * 0.52), 600)
        sub_y = top + block_h + round(H * GAP * 0.42)
        draw.text((W / 2, sub_y), sub, font=sf, fill=ACCENT, anchor="ms")

    area_top = top + block_h + round(H * GAP)
    area_h = H - area_top - round(H * BOTTOM_MARGIN)
    area_w = W - 2 * round(W * SIDE_MARGIN)
    rw, rh = raw.size
    scale = min(area_w / rw, area_h / rh)
    sw, sh = round(rw * scale), round(rh * scale)
    x = (W - sw) // 2
    y = area_top + (area_h - sh) // 2
    radius = CORNER * sw

    blur = round(0.035 * sw)
    pad = blur * 3
    shadow = Image.new("RGBA", (sw + 2 * pad, sh + 2 * pad), (0, 0, 0, 0))
    smask = Image.new("L", shadow.size, 0)
    ImageDraw.Draw(smask).rounded_rectangle((pad, pad, pad + sw, pad + sh), radius=radius, fill=190)
    shadow.putalpha(smask.filter(ImageFilter.GaussianBlur(blur)))
    canvas.alpha_composite(shadow, (x - pad, y - pad + round(0.012 * H)))

    b = BORDER_PX
    ring = Image.new("RGBA", (sw + 2 * b, sh + 2 * b), BORDER + (255,))
    ring.putalpha(rounded_mask(ring.size, radius + b))
    canvas.alpha_composite(ring, (x - b, y - b))

    shot = raw.convert("RGB").resize((sw, sh), Image.LANCZOS).convert("RGBA")
    shot.putalpha(rounded_mask((sw, sh), radius))
    canvas.alpha_composite(shot, (x, y))
    return canvas.convert("RGB")


# Capture window inside the committed composed frames (compose geometry).
CAP_BOX = (138, 501, 138 + 1043, 501 + 2267)


def extract_capture(composed_name: str) -> Image.Image:
    im = Image.open(ENUS / composed_name).convert("RGB")
    return im.crop(CAP_BOX)


def phone(canvas: Image.Image, capture: Image.Image, x: int, y: int, w: int) -> None:
    """Paste capture at (x, y) with width w, rounded corners + border + shadow."""
    scale = w / capture.width
    h = round(capture.height * scale)
    radius = round(CORNER * w)
    blur = round(0.035 * w)
    pad = blur * 3
    shadow = Image.new("RGBA", (w + 2 * pad, h + 2 * pad), (0, 0, 0, 0))
    smask = Image.new("L", shadow.size, 0)
    ImageDraw.Draw(smask).rounded_rectangle((pad, pad, pad + w, pad + h), radius=radius, fill=190)
    shadow.putalpha(smask.filter(ImageFilter.GaussianBlur(blur)))
    canvas.alpha_composite(shadow, (x - pad, y - pad + blur // 2))
    b = 3
    ring = Image.new("RGBA", (w + 2 * b, h + 2 * b), BORDER + (255,))
    ring.putalpha(rounded_mask(ring.size, radius + b))
    canvas.alpha_composite(ring, (x - b, y - b))
    shot = capture.resize((w, h), Image.LANCZOS).convert("RGBA")
    shot.putalpha(rounded_mask((w, h), radius))
    canvas.alpha_composite(shot, (x, y))


def icon(size_px: int) -> Image.Image:
    im = Image.open(ICON_SRC).convert("RGB").resize((size_px, size_px), Image.LANCZOS).convert("RGBA")
    im.putalpha(rounded_mask((size_px, size_px), size_px * 0.225))
    return im


def centered(draw, cx, y, text, fnt, fill, anchor="ms"):
    draw.text((cx, y), text, font=fnt, fill=fill, anchor=anchor)


def build_header(size, path):
    W, H = size
    canvas = gradient(size).convert("RGBA")
    draw = ImageDraw.Draw(canvas)
    s = W / 5244.0  # design scale relative to the big canvas
    mx = round(420 * s)
    # wordmark row
    ic = round(300 * s)
    wy = round(430 * s)
    canvas.alpha_composite(icon(ic), (mx, wy))
    wf = font(round(150 * s), 800)
    draw.text((mx + ic + round(55 * s), wy + ic // 2), "FinalCap",
              font=wf, fill=INK, anchor="lm")
    # headline (top-anchored so it can never collide with the wordmark row)
    hf_size = round(370 * s)
    lines = ["Edit videos", "by chatting"]
    while hf_size > 100:
        hf = font(hf_size, 800)
        if max(hf.getlength(l) for l in lines) <= W * 0.52:
            break
        hf_size -= 10
    lh = round(hf_size * 1.14)
    hy = max(round(H * 0.40), wy + ic + round(300 * s))
    for i, line in enumerate(lines):
        draw.text((mx, hy + i * lh), line, font=hf, fill=INK, anchor="la")
    # privacy line
    pf = font(round(165 * s), 600)
    draw.text((mx, hy + 2 * lh + round(110 * s)), "No upload to edit",
              font=pf, fill=ACCENT, anchor="la")
    # phone: bottom flush on the tall canvas, height-fitted on the short one
    cap = extract_capture("iphone-69-02-chat-the-edit.png")
    pw = round(1150 * s)
    ph = round(cap.height * pw / cap.width)
    if ph > H - round(120 * s):
        ph = H - round(120 * s)
        pw = round(cap.width * ph / cap.height)
        phone(canvas, cap, W - mx - pw, round(60 * s), pw)
    else:
        phone(canvas, cap, W - mx - pw, H - ph, pw)
    canvas.convert("RGB").save(path, "PNG", optimize=True)
    print(path.name, size)


def build_search(path):
    W, H = 3840, 2560
    canvas = gradient((W, H)).convert("RGBA")
    draw = ImageDraw.Draw(canvas)
    cx = W // 2
    ic = 260
    canvas.alpha_composite(icon(ic), (cx - ic // 2, 120))
    wf = font(150, 800)
    draw.text((cx, 120 + ic + 55), "FinalCap", font=wf, fill=INK, anchor="ma")
    hf = font(290, 800)
    lh = round(290 * 1.14)
    hy = 720
    for i, line in enumerate(["Edit videos", "by chatting"]):
        draw.text((cx, hy + i * lh), line, font=hf, fill=INK, anchor="ma")
    pf = font(150, 600)
    amber_y = hy + 2 * lh + 70
    draw.text((cx, amber_y), "No upload to edit", font=pf, fill=ACCENT, anchor="ma")
    cap = extract_capture("iphone-69-02-chat-the-edit.png")
    pw = 820
    phone(canvas, cap, cx - pw // 2, amber_y + 280, pw)
    canvas.convert("RGB").save(path, "PNG", optimize=True)
    print(path.name, (W, H))


def main():
    # 1. kept frames, copied as-is
    copies = [
        ("iphone-69-02-chat-the-edit.png", "iphone-01-chat-the-edit.png"),
        ("iphone-69-05-see-it-first.png", "iphone-03-see-it-first.png"),
        ("iphone-69-06-add-a-title.png", "iphone-04-add-a-title.png"),
        ("iphone-69-07-color-on-command.png", "iphone-05-color-on-command.png"),
    ]
    for src, dst in copies:
        shutil.copyfile(ENUS / src, OUT / dst)
        print("copied", dst)

    # 2. captions: real device capture + new headline
    cap_raw = Image.open(ENUS / "iphone-69-03-captions.png").convert("RGB")
    compose_frame(cap_raw, "Captions in your language").save(
        OUT / "iphone-02-captions.png", "PNG", optimize=True)
    print("built iphone-02-captions.png")

    # 6. privacy: iPad 06 design copy, real capture extracted from 04-say-the-trim
    priv_cap = extract_capture("iphone-69-04-say-the-trim.png")
    compose_frame(priv_cap, "Save to Photos. Stays on device.",
                  sub="Export without an upload").save(
        OUT / "iphone-06-save-to-photos.png", "PNG", optimize=True)
    print("built iphone-06-save-to-photos.png")

    # 7. timeline: real device capture + new headline
    tl_raw = Image.open(ENUS / "iphone-69-01-timeline.png").convert("RGB")
    compose_frame(tl_raw, "A real timeline when you need it").save(
        OUT / "iphone-07-timeline.png", "PNG", optimize=True)
    print("built iphone-07-timeline.png")

    build_header((5244, 2950), OUT / "header-5244x2950.png")
    build_header((3840, 1646), OUT / "header-3840x1646.png")
    build_search(OUT / "search-results-3840x2560.png")


if __name__ == "__main__":
    main()

def build_contact_sheet():
    items = [
        ("header-5244x2950.png", "HEADER 5244x2950"),
        ("search-results-3840x2560.png", "SEARCH RESULTS 3840x2560"),
        ("iphone-01-chat-the-edit.png", "iPhone 01 - Chat the edit"),
        ("iphone-02-captions.png", "iPhone 02 - Captions"),
        ("iphone-03-see-it-first.png", "iPhone 03 - See it first"),
        ("iphone-04-add-a-title.png", "iPhone 04 - Add a title"),
        ("iphone-05-color-on-command.png", "iPhone 05 - Color"),
        ("iphone-06-save-to-photos.png", "iPhone 06 - Save to Photos"),
        ("iphone-07-timeline.png", "iPhone 07 - Timeline"),
    ]
    W = 2800
    gap = 40
    label_h = 64
    lf = font(38, 600)
    rows = []
    # row 1: header + search side by side at h=760
    h1 = 760
    w_hdr = round(5244 * h1 / 2950)
    w_srch = round(3840 * h1 / 2560)
    rows.append([("header-5244x2950.png", "HEADER - 5244 x 2950", w_hdr, h1),
                 ("search-results-3840x2560.png", "SEARCH RESULTS - 3840 x 2560", w_srch, h1)])
    # rows 2-3: iPhone frames at h=1050
    h2 = 1050
    w_ip = round(1320 * h2 / 2868)
    ip = [(n, l, w_ip, h2) for n, l in items[2:]]
    rows.append(ip[:4])
    rows.append(ip[4:])
    total_h = sum(max(c[3] for c in r) + label_h + gap for r in rows) + gap
    sheet = gradient((W, total_h)).convert("RGBA")
    draw = ImageDraw.Draw(sheet)
    y = gap
    for r in rows:
        rh = max(c[3] for c in r)
        total_w = sum(c[2] for c in r) + gap * (len(r) - 1)
        x = (W - total_w) // 2
        for name, label, w, h in r:
            im = Image.open(OUT / name).convert("RGB").resize((w, h), Image.LANCZOS)
            sheet.alpha_composite(im.convert("RGBA"), (x, y))
            draw.text((x + w / 2, y + h + 10), label, font=lf, fill=MUTED, anchor="ma")
            x += w + gap
        y += rh + label_h + gap
    sheet.convert("RGB").save(OUT / "contact-sheet.png", "PNG", optimize=True)
    print("contact-sheet.png", sheet.size)
