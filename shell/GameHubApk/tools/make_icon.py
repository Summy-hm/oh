#!/usr/bin/env python3
"""
GameHub 启动图标生成脚本（字标 + 副标题）。

设计：咖啡棕纯色底，上方白色粗体 G，下方一行白色小字 “Game hub”。
无渐变、无光晕、无手柄图形。

输出：
  mipmap-<dpi>/ic_launcher.png             旧版启动器图标（棕底）
  mipmap-<dpi>/ic_launcher_foreground.png  Adaptive 前景（透明底字标组合）
背景色见 res/values/colors.xml（与 BROWN 一致）。

依赖：Pillow。重新生成：python3 tools/make_icon.py
"""
import os
from PIL import Image, ImageDraw, ImageFont

S = 1024
BROWN = (111, 78, 55, 255)     # #6F4E37 咖啡棕
WHITE = (255, 255, 255, 255)

G_TEXT = "G"
SUB_TEXT = "Game hub"

G_RATIO = 0.50                 # G 字号 / 画布
SUB_RATIO = 0.092              # 副标题字号 / 画布
GAP_RATIO = 0.030              # G 与副标题间距 / 画布
TRACK_RATIO = 0.045            # 副标题字间距（em 比例）

HERE = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(HERE, "..", "app", "src", "main", "res")

LEGACY = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
FOREGROUND = {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}

BOLD_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
]
REGULAR_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
]


def load_font(size, bold=True):
    candidates = BOLD_CANDIDATES if bold else REGULAR_CANDIDATES
    for p in candidates:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def tracked_width(draw, text, font, tracking):
    total = 0.0
    for i, ch in enumerate(text):
        total += font.getlength(ch)
        if i < len(text) - 1:
            total += tracking
    return total


def draw_tracked(draw, x, y, text, font, fill, tracking):
    cx = x
    for i, ch in enumerate(text):
        draw.text((cx, y), ch, font=font, fill=fill)
        cx += font.getlength(ch)
        if i < len(text) - 1:
            cx += tracking


def render(with_background):
    """绘制 1024 基准图标；with_background=True 铺棕底，否则透明（adaptive 前景）。"""
    img = Image.new("RGBA", (S, S), BROWN if with_background else (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    g_font = load_font(int(S * G_RATIO), bold=True)
    sub_font = load_font(int(S * SUB_RATIO), bold=False)
    tracking = S * SUB_RATIO * TRACK_RATIO

    # 用墨迹 bbox 测量，避免字体 em 留白导致视觉不居中
    g_bbox = d.textbbox((0, 0), G_TEXT, font=g_font)
    s_bbox = d.textbbox((0, 0), SUB_TEXT, font=sub_font)

    g_w = g_bbox[2] - g_bbox[0]
    g_h = g_bbox[3] - g_bbox[1]
    s_h = s_bbox[3] - s_bbox[1]
    s_w = tracked_width(d, SUB_TEXT, sub_font, tracking)

    gap = S * GAP_RATIO
    total_h = g_h + gap + s_h
    top = (S - total_h) / 2

    # G：水平居中，墨迹顶部对齐 top
    g_x = (S - g_w) / 2 - g_bbox[0]
    g_y = top - g_bbox[1]
    d.text((g_x, g_y), G_TEXT, font=g_font, fill=WHITE)

    # 副标题：位于 G 下方，按跟踪宽度水平居中
    s_ink_top = top + g_h + gap
    s_x = (S - s_w) / 2
    s_y = s_ink_top - s_bbox[1]
    draw_tracked(d, s_x, s_y, SUB_TEXT, sub_font, WHITE, tracking)

    return img


def save_resized(src, px, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    src.resize((px, px), Image.LANCZOS).save(path, "PNG")


def main():
    legacy = render(True)

    # adaptive 前景需落在中心约 66% 安全区：整体缩到 0.82 并居中
    content = render(False)
    target = int(S * 0.82)
    smaller = content.resize((target, target), Image.LANCZOS)
    foreground = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    off = (S - target) // 2
    foreground.alpha_composite(smaller, (off, off))

    preview = "/tmp/gamehub-icon-preview.png"
    legacy.save(preview)
    print("preview:", preview)

    for dpi, px in LEGACY.items():
        save_resized(legacy, px, os.path.join(RES, f"mipmap-{dpi}", "ic_launcher.png"))
    for dpi, px in FOREGROUND.items():
        save_resized(foreground, px,
                     os.path.join(RES, f"mipmap-{dpi}", "ic_launcher_foreground.png"))
    print("icons written under", RES)


if __name__ == "__main__":
    main()
