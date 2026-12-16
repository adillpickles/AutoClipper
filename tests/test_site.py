"""Checks for the static landing page in site/: its outside links stay in one place.

site/config.js holds the sample app's and the installer's URLs; main.js points every link marked
`data-link` at them. The same URLs sit in those links' hrefs for visitors without JavaScript.
CI runs this file through .github/workflows/site.yml when only site/ changes.
"""

import re
from collections import Counter
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path

SITE = Path(__file__).resolve().parents[1] / "site"
REPO = "https://github.com/adillpickles/AutoClipper"

# Every call to action on the page: (where it is, its accessible name, which URL it opens).
# "top" is the hero, "header" the nav; the rest are section ids. The Try it yourself picture is
# a second, unlabelled way into the sample (aria-hidden, out of the tab order).
EXPECTED_CTAS = Counter(
    [
        ("header", "Try it", "sample"),
        ("header", "Download", "download"),
        ("top", "Get AutoClipper", "download"),
        ("top", "Try the sample", "sample"),
        ("how", "See the math on a real stream", "math"),
        ("try", "Try the sample", "sample"),
        ("try", "", "sample"),
        ("get", "Download for Windows", "download"),
    ]
)


def _config_value(name: str) -> str:
    text = (SITE / "config.js").read_text(encoding="utf-8")
    match = re.search(rf'\b{name}:\s*"([^"]+)"', text)
    assert match, f"site/config.js has no {name}"
    return match.group(1)


def _targets() -> dict[str, str]:
    return {
        "sample": _config_value("sampleApp").rstrip("/") + "/?tour=1",
        "math": _config_value("sampleApp").rstrip("/") + "/how-it-works",
        "download": _config_value("download"),
    }


@dataclass
class _Link:
    where: str
    href: str
    marker: str | None
    label: str
    text: list[str] = field(default_factory=list)

    @property
    def name(self) -> str:
        return self.label or " ".join("".join(self.text).split())


class _Page(HTMLParser):
    """Collects every link with the section it sits in, its accessible name and its marker."""

    def __init__(self) -> None:
        super().__init__()
        self.links: list[_Link] = []
        self.loop_tiles: list[str] = []
        self.walkthroughs: list[str] = []
        self._where: list[str] = []
        self._open: _Link | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        if tag in ("header", "footer"):
            self._where.append(tag)
        elif tag == "section":
            self._where.append(values.get("id") or "section")
        if values.get("data-loop") is not None:
            self.loop_tiles.append(values["data-loop"] or "")
        if values.get("data-walkthrough"):
            self.walkthroughs.append(values["data-walkthrough"] or "")
        if tag == "a":
            self._open = _Link(
                where=self._where[-1] if self._where else "",
                href=values.get("href") or "",
                marker=values.get("data-link"),
                label=values.get("aria-label") or "",
            )
            self.links.append(self._open)

    def handle_endtag(self, tag: str) -> None:
        if tag in ("header", "footer", "section") and self._where:
            self._where.pop()
        elif tag == "a":
            self._open = None

    def handle_data(self, data: str) -> None:
        if self._open is not None:
            self._open.text.append(data)


def _page() -> _Page:
    page = _Page()
    page.feed((SITE / "index.html").read_text(encoding="utf-8"))
    return page


def _kind(link: _Link, targets: dict[str, str]) -> str | None:
    """Which outside URL a link means, from its marker or from where its href points."""
    if link.marker:
        return link.marker
    sample_host = targets["sample"].split("/?", 1)[0]
    if link.href.startswith(sample_host):
        return "math" if "/how-it-works" in link.href else "sample"
    if "/releases/latest/download/" in link.href:
        return "download"
    return None


def test_every_call_to_action_is_marked_and_points_at_config() -> None:
    # Find the calls to action by section and name, not by marker: a link that loses its marker
    # (so main.js no longer updates it) or keeps a stale URL fails here.
    targets = _targets()
    page = _page()
    found = Counter(
        (link.where, link.name, kind)
        for link in page.links
        if (kind := _kind(link, targets)) is not None
    )
    assert found == EXPECTED_CTAS

    for link in page.links:
        kind = _kind(link, targets)
        if kind is None:
            continue
        assert link.marker == kind, f'"{link.name}" in {link.where} needs data-link="{kind}"'
        assert link.href == targets[kind], (
            f'"{link.name}" in {link.where} points at {link.href}; config.js says {targets[kind]}'
        )


def test_named_calls_to_action_exist_even_without_a_marker() -> None:
    # The same check from the other side: each expected name is on the page in its section,
    # whatever its href or marker says.
    names = Counter((link.where, link.name) for link in _page().links)
    for where, name, _ in EXPECTED_CTAS:
        assert names[(where, name)] >= 1, f'no "{name}" link in {where}'


def test_github_icon_link_is_labelled() -> None:
    github = [link for link in _page().links if link.where == "header" and link.href == REPO]
    assert [link.name for link in github] == ["AutoClipper on GitHub"]


def test_try_links_carry_no_job_ids() -> None:
    assert not any("job_" in link.href for link in _page().links)


def test_every_clip_tile_has_a_loop() -> None:
    text = (SITE / "config.js").read_text(encoding="utf-8")
    loops = re.findall(r'path:\s*"([^"]+\.mp4)"', text)
    tiles = _page().loop_tiles

    assert tiles == [str(i) for i in range(len(tiles))]
    assert len(loops) == len(tiles)


def test_walkthrough_loop_files_exist_and_stay_small() -> None:
    # main.js plays <base>.webm, or <base>.mp4 where VP9 can't play. Both live in git (the
    # .gitignore allows exactly these), so they stay under the 500 KB large-file hook.
    assert _page().walkthroughs == ["assets/try-walkthrough"]
    for ext in ("webm", "mp4"):
        video = SITE / f"assets/try-walkthrough.{ext}"
        assert video.is_file(), f"{video.name} is missing"
        assert video.stat().st_size <= 500 * 1024, f"{video.name} is over 500 KB"
