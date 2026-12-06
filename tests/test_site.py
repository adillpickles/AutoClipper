"""Checks for the static landing page in site/: its outside links stay in one place."""

import re
from html.parser import HTMLParser
from pathlib import Path

SITE = Path(__file__).resolve().parents[1] / "site"


def _config_value(name: str) -> str:
    text = (SITE / "config.js").read_text(encoding="utf-8")
    match = re.search(rf'\b{name}:\s*"([^"]+)"', text)
    assert match, f"site/config.js has no {name}"
    return match.group(1)


class _Links(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[tuple[str, str]] = []
        self.loop_tiles: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if tag == "a" and values.get("data-link"):
            self.links.append((values["data-link"] or "", values.get("href") or ""))
        if values.get("data-loop") is not None:
            self.loop_tiles.append(values["data-loop"] or "")


def _page() -> _Links:
    parser = _Links()
    parser.feed((SITE / "index.html").read_text(encoding="utf-8"))
    return parser


def test_no_javascript_hrefs_match_config() -> None:
    # main.js rewrites these from config.js; the hrefs in the HTML are what visitors without
    # JavaScript follow. When you change a URL in config.js, change the matching hrefs too.
    sample = _config_value("sampleApp").rstrip("/") + "/?tour=1"
    download = _config_value("download")
    links = _page().links

    assert {kind for kind, _ in links} == {"sample", "download"}
    for kind, href in links:
        expected = sample if kind == "sample" else download
        assert href == expected, f'a data-link="{kind}" points at {href}, config.js says {expected}'


def test_try_links_carry_no_job_ids() -> None:
    assert not any("job_" in href for _, href in _page().links)


def test_every_clip_tile_has_a_loop() -> None:
    text = (SITE / "config.js").read_text(encoding="utf-8")
    loops = re.findall(r'path:\s*"([^"]+\.mp4)"', text)
    tiles = _page().loop_tiles

    assert tiles == [str(i) for i in range(len(tiles))]
    assert len(loops) == len(tiles)
