#!/usr/bin/env python3
"""Generate Helio app icons (SVG, PNG, and multi-size ICO)."""
import io
from pathlib import Path

import cairosvg
from PIL import Image

HERE = Path(__file__).resolve().parent
ICONS = HERE / "icons"

# Helio's charged-sun mark pairs the product's solar focus with live energy.
# The four broad rays and bolt remain legible at a 16 px browser-tab size.
SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#0b0d0a"/>
  <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill="none" stroke="#d8f36a" stroke-opacity="0.16"/>
  <g fill="none" stroke="#d8f36a" stroke-width="2.2" stroke-linecap="round">
    <path d="M8.1 8.1l2.3 2.3"/>
    <path d="M23.9 8.1l-2.3 2.3"/>
    <path d="M8.1 23.9l2.3-2.3"/>
    <path d="M23.9 23.9l-2.3-2.3"/>
  </g>
  <circle cx="16" cy="16" r="6.6" fill="#d8f36a"/>
  <path d="m17.35 10.7-4.65 6.2h3.02l-1.04 4.45 4.66-6.2h-3.01z" fill="#0b0d0a"/>
</svg>
"""

PNG_SIZES = (180, 192, 512)
ICO_SIZES = ((16, 16), (32, 32), (48, 48))


def render_png(size: int) -> bytes:
    return cairosvg.svg2png(
        bytestring=SVG.encode("utf-8"),
        output_width=size,
        output_height=size,
    )


def main() -> None:
    ICONS.mkdir(exist_ok=True)

    svg_path = ICONS / "icon.svg"
    svg_path.write_text(SVG, encoding="utf-8")
    print(f"wrote {svg_path}")

    for size in PNG_SIZES:
        out = ICONS / f"icon-{size}.png"
        out.write_bytes(render_png(size))
        print(f"wrote {out}")

    # Pillow builds every requested ICO layer from one high-resolution source.
    # Supplying separate small source images only preserved the first 16 px layer.
    ico_source = Image.open(io.BytesIO(render_png(256))).convert("RGBA")
    ico_path = HERE / "favicon.ico"
    ico_source.save(ico_path, format="ICO", sizes=list(ICO_SIZES))
    print(f"wrote {ico_path}")


if __name__ == "__main__":
    main()
