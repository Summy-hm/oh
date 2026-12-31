#!/usr/bin/env python3
"""生成 GameHub Windows 图标 gamehub.ico：咖啡棕底 + 白色 G + “Game hub”。
与 Android 图标同一套视觉，无手柄、无渐变、无光晕。依赖 Pillow。"""
import os
from PIL import Image, ImageDraw, ImageFont

S = 1024
BG = (0, 0, 0, 255)            # #000000 纯黑底
WHITE = (255, 255, 255, 255)
G_TEXT = "G"
SUB_TEXT = "Game hub"
G_RATIO = 0.50
SUB_RATIO = 0.092
GAP_RATIO = 0.030
TRACK_RATIO = 0.045

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "work", "gamehub.ico")

BOLD = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
]
REGULAR = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
]


def font(size, bold):
    for p in (BOLD if bold else REGULAR):
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def tracked_width(d, text, f, tracking):
    w = 0.0
    for i, ch in enumerate(text):
        w += f.getlength(ch)
        if i < len(text) - 1:
            w += tracking
    return w


def draw_tracked(d, x, y, text, f, fill, tracking):
    cx = x
    for i, ch in enumerate(text):
        d.text((cx, y), ch, font=f, fill=fill)
        cx += f.getlength(ch)
        if i < len(text) - 1:
            cx += tracking


def render():
    img = Image.new("RGBA", (S, S), BG)
    d = ImageDraw.Draw(img)
    gf = font(int(S * G_RATIO), True)
    sf = font(int(S * SUB_RATIO), False)
    tracking = S * SUB_RATIO * TRACK_RATIO

    gb = d.textbbox((0, 0), G_TEXT, font=gf)
    sb = d.textbbox((0, 0), SUB_TEXT, font=sf)
    gw, gh = gb[2] - gb[0], gb[3] - gb[1]
    sh = sb[3] - sb[1]
    sw = tracked_width(d, SUB_TEXT, sf, tracking)
    gap = S * GAP_RATIO
    top = (S - (gh + gap + sh)) / 2

    d.text(((S - gw) / 2 - gb[0], top - gb[1]), G_TEXT, font=gf, fill=WHITE)
    sy = top + gh + gap
    draw_tracked(d, (S - sw) / 2, sy - sb[1], SUB_TEXT, sf, WHITE, tracking)
    return img


def main():
    img = render()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64),
             (128, 128), (256, 256)]
    img.save(os.path.abspath(OUT), format="ICO", sizes=sizes)
    preview = "/tmp/gamehub-ico-preview.png"
    img.resize((256, 256), Image.LANCZOS).save(preview)
    print("ico:", os.path.abspath(OUT), os.path.getsize(OUT), "bytes")
    print("preview:", preview)


if __name__ == "__main__":
    main()
