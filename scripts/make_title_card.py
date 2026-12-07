# /// script
# requires-python = ">=3.12"
# dependencies = ["fonttools[woff]", "uharfbuzz"]
# ///
"""Draw the README's animated title card, docs/img/title-card.svg.

The landing page's hero as a banner: "Turn a long Twitch VOD into" over a phrase that rotates
through the site's four. The text is converted to outlines from site/assets/fonts, because
GitHub serves repo SVGs under a strict CSP that blocks fonts. Run it with its own throwaway
environment (no project dependencies):

    uv run scripts/make_title_card.py
"""
# pyright: reportMissingImports=false, reportMissingModuleSource=false

import io
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parents[1]
FONT = ROOT / "site/assets/fonts/inter-latin-wght-normal.woff2"
OUT = ROOT / "docs/img/title-card.svg"

W, H = 1200, 360
HEADLINE = "Turn a long Twitch VOD into"
PHRASES = ["clips worth posting.", "a week of posts.", "your best moments.", "a highlights reel."]
SUBLINE = "Paste a VOD link, get its top 10 moments as captioned vertical clips."
STEP_S = 2.5  # how long each phrase shows, as on the site (main.js)
CYCLE_S = STEP_S * len(PHRASES)

# One phrase at a time: each rises in, holds, and is gone before the next starts.
STYLE = f"""
.p{{opacity:0;animation:rot {CYCLE_S}s infinite}}
.p0{{opacity:1}}
.bar{{transform-box:fill-box;transform-origin:left;
animation:sweep {CYCLE_S}s infinite;animation-delay:inherit}}
@keyframes rot{{0%{{opacity:0;transform:translateY(18px)}}
4%,21%{{opacity:1;transform:none}}
25%,100%{{opacity:0;transform:translateY(-18px)}}}}
@keyframes sweep{{0%,4%{{transform:scaleX(0)}}10%,100%{{transform:scaleX(1)}}}}
@media (prefers-reduced-motion:reduce){{.p,.bar{{animation:none}}.p{{opacity:0}}.p0{{opacity:1}}}}
"""

# The landing page's dark canvas with its pink glow from the top and a touch of violet.
BACKDROP = f"""<defs>
<radialGradient id="pink" cx="600" cy="0" r="620" gradientUnits="userSpaceOnUse"
 gradientTransform="matrix(1 0 0 .55 0 0)"><stop offset="0" stop-color="#f472b6"
 stop-opacity=".28"/><stop offset=".72" stop-color="#f472b6" stop-opacity="0"/></radialGradient>
<radialGradient id="violet" cx="190" cy="20" r="380" gradientUnits="userSpaceOnUse"><stop
 offset="0" stop-color="#a78bfa" stop-opacity=".16"/><stop offset=".7" stop-color="#a78bfa"
 stop-opacity="0"/></radialGradient>
<clipPath id="card"><rect width="{W}" height="{H}" rx="28"/></clipPath>
</defs>
<g clip-path="url(#card)">
<rect width="{W}" height="{H}" fill="#0e0e10"/>
<rect width="{W}" height="{H}" fill="url(#pink)"/>
<rect width="{W}" height="{H}" fill="url(#violet)"/>
</g>
<rect x=".5" y=".5" width="{W - 1}" height="{H - 1}" rx="27.5" fill="none" stroke="#fff"
 stroke-opacity=".08"/>"""


def load(weight: int) -> tuple[TTFont, hb.Font]:
    """Inter at one weight, as a fontTools font (outlines) and a HarfBuzz font (shaping)."""
    font = instantiateVariableFont(TTFont(FONT), {"wght": weight})
    font.flavor = None
    buf = io.BytesIO()
    font.save(buf)
    return font, hb.Font(hb.Face(buf.getvalue()))


def outline(
    text: str, weight: int, size: float, tracking: float, baseline: float
) -> tuple[str, float, float]:
    """Return the text's horizontally centred SVG path, its left edge and its width."""
    font, hbfont = load(weight)
    upem = font["head"].unitsPerEm
    scale = size / upem
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(hbfont, buf, {"kern": True, "liga": True})
    order = font.getGlyphOrder()
    glyphs = font.getGlyphSet()
    track = tracking * upem
    width = (sum(p.x_advance + track for p in buf.glyph_positions) - track) * scale
    left = (W - width) / 2
    pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
    x = 0.0
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions, strict=True):
        dx = left + (x + pos.x_offset) * scale
        affine = (scale, 0, 0, -scale, dx, baseline - pos.y_offset * scale)
        glyphs[order[info.codepoint]].draw(TransformPen(pen, affine))
        x += pos.x_advance + track
    return pen.getCommands(), left, width


def main() -> None:
    """Write the SVG and print its size."""
    size, lead = 66, 70
    line1, line2 = 138, 138 + lead
    head, _, _ = outline(HEADLINE, 650, size, -0.04, line1)
    sub, _, _ = outline(SUBLINE, 400, 22, 0, line2 + 70)
    words = []
    for i, phrase in enumerate(PHRASES):
        path, left, width = outline(phrase, 650, size, -0.04, line2)
        pad = 0.06 * size
        bar = (
            f'<rect class="bar" x="{left - pad:.1f}" y="{line2 - 0.3 * size:.1f}" '
            f'width="{width + 2 * pad:.1f}" height="{0.36 * size:.1f}" fill="#a78bfa" '
            'fill-opacity=".3"/>'
        )
        delay = -((CYCLE_S - STEP_S * i) % CYCLE_S)
        cls = "p p0" if i == 0 else "p"
        words.append(
            f'<g class="{cls}" style="animation-delay:{delay}s">{bar}<path d="{path}"/></g>'
        )
    label = f"{HEADLINE} {PHRASES[0]}"
    svg = "\n".join(
        [
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" '
            f'height="{H}" role="img" aria-label="{label}">',
            f"<style>{STYLE}</style>",
            BACKDROP,
            f'<path fill="#fafafa" d="{head}"/>',
            f'<g fill="#fafafa">{"".join(words)}</g>',
            f'<path fill="#a1a1aa" d="{sub}"/>',
            "</svg>\n",
        ]
    )
    OUT.write_text(svg, encoding="utf-8", newline="\n")
    print(f"{OUT.relative_to(ROOT).as_posix()}: {len(svg.encode()) / 1024:.0f} KB")


if __name__ == "__main__":
    main()
