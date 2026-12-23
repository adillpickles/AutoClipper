"""Checks for the static landing page in site/: its outside links stay in one place.

site/config.js holds the sample app's, the downloads' and the repository's URLs; main.js points
every link marked `data-link` at them. The same URLs sit in those links' hrefs for visitors
without JavaScript. The page also has to keep what the project page promises (#70): the demo, the
repository, the app download and the hosted sample, with every local file it names in site/.
CI runs this file through .github/workflows/site.yml when only site/ changes.
"""

import re
import struct
from collections import Counter
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
REPO = "https://github.com/adillpickles/AutoClipper"

# Every call to action on the page: (where it is, its accessible name, which URL it opens).
# "top" is the hero, "header" the nav, "mac-steps" the pop-up; the rest are section ids. The Try
# it yourself picture is a second, unlabelled way into the sample (aria-hidden, out of the tab
# order).
EXPECTED_CTAS = Counter(
    [
        ("header", "Try it", "sample"),
        ("header", "AutoClipper on GitHub", "repo"),
        ("top", "Download for Windows", "downloadWindows"),
        ("top", "Download for Mac", "downloadMac"),
        ("top", "Try the sample", "sample"),
        ("how", "See the math on a real stream", "math"),
        ("try", "Try the sample", "sample"),
        ("try", "", "sample"),
        ("get", "Download for Windows", "downloadWindows"),
        ("get", "Windows guide", "guideWindows"),
        ("get", "Download for Mac", "downloadMac"),
        ("get", "Mac guide", "guideMac"),
        ("get", "All releases", "releases"),
        ("get", "Try the sample", "sample"),
        ("get", "run it from source", "source"),
        ("footer", "Source on GitHub", "repo"),
        ("footer", "Releases", "releases"),
        ("mac-steps", "Mac guide", "guideMac"),
    ]
)


def _config_value(name: str) -> str:
    text = (SITE / "config.js").read_text(encoding="utf-8")
    match = re.search(rf'\b{name}:\s*"([^"]+)"', text)
    assert match, f"site/config.js has no {name}"
    return match.group(1)


def _targets() -> dict[str, str]:
    sample_app = _config_value("sampleApp").rstrip("/")
    repo = _config_value("repo").rstrip("/")
    return {
        "sample": sample_app + "/?tour=1",
        "math": sample_app + "/how-it-works",
        "downloadWindows": _config_value("downloadWindows"),
        "downloadMac": _config_value("downloadMac"),
        "repo": repo,
        "releases": repo + "/releases",
        "source": repo + "#getting-started",
        "guideWindows": repo + "/blob/main/docs/user/windows-app.md",
        "guideMac": repo + "/blob/main/docs/user/mac-app.md",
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
        # Every element as (tag, attributes, the section it sits in), in page order.
        self.elements: list[tuple[str, dict[str, str | None], str]] = []
        self._where: list[str] = []
        self._open: _Link | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = dict(attrs)
        self.elements.append((tag, values, self._where[-1] if self._where else ""))
        if tag in ("header", "footer"):
            self._where.append(tag)
        elif tag in ("section", "dialog"):
            self._where.append(values.get("id") or tag)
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
        if tag in ("header", "footer", "section", "dialog") and self._where:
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
    if "/releases/" in link.href:
        name = link.href.rsplit("/", 1)[1]
        if name.endswith(".exe"):
            return "downloadWindows"
        if name.endswith(".dmg"):
            return "downloadMac"
    for kind in ("repo", "releases", "source", "guideWindows", "guideMac"):
        if link.href == targets[kind]:
            return kind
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


def test_page_gives_the_demo_repo_download_and_sample_links() -> None:
    # What the project page has to offer (#70), wherever it sits on the page: a demo to watch,
    # the repository, the app downloads (with the releases page as the way to older versions)
    # and the hosted sample.
    targets = _targets()
    page = _page()
    hrefs = {link.href for link in page.links}

    for kind in ("repo", "downloadWindows", "downloadMac", "releases", "sample"):
        assert targets[kind] in hrefs, f"no link to {targets[kind]}"
    assert targets["repo"] == REPO

    demo = [values for tag, values, where in page.elements if tag == "video" and where == "demo"]
    assert len(demo) == 1, "the demo section needs its video"
    assert "controls" in demo[0], "without JavaScript the demo plays from its controls"
    assert "autoplay" not in demo[0], "main.js starts the demo, so reduced motion can stop it"
    sources = [
        values.get("src") or ""
        for tag, values, where in page.elements
        if tag == "source" and where == "demo"
    ]
    assert sorted(Path(src).suffix for src in sources) == [".mp4", ".webm"]


def test_header_download_shows_both_systems() -> None:
    # "Download" in the header can't know which file someone needs: it goes to the section that
    # has both.
    page = _page()
    assert [link.href for link in page.links if link.name == "Download"] == ["#get"]
    in_section = {link.marker for link in page.links if link.where == "get"}
    assert {"downloadWindows", "downloadMac"} <= in_section


def test_windows_download_is_the_installer_the_packaging_builds() -> None:
    # The buttons download `releases/latest/download/<name>`: a release whose installer has
    # another name would turn every button into a 404. The installer script names the file.
    script = (ROOT / "packaging/windows/AutoClipper.iss").read_text(encoding="utf-8")
    match = re.search(r"^OutputBaseFilename=(\S+)", script, flags=re.MULTILINE)
    assert match, "packaging/windows/AutoClipper.iss has no OutputBaseFilename"

    expected = f"{REPO}/releases/latest/download/{match.group(1)}.exe"
    assert _targets()["downloadWindows"] == expected


def test_mac_download_names_the_release_that_has_it() -> None:
    # The Mac app is built by hand on a Mac, so the newest release may not have one: the link
    # names a release instead of `latest`. The packaging script names the file.
    script = (ROOT / "scripts/package_macos.py").read_text(encoding="utf-8")
    name = re.search(r'^APP_NAME = "(\w+)"', script, flags=re.MULTILINE)
    assert name, "scripts/package_macos.py has no APP_NAME"
    assert 'dmg = output_dir / f"{APP_NAME}.dmg"' in script

    pattern = rf"{re.escape(REPO)}/releases/download/v\d+\.\d+\.\d+/{name.group(1)}\.dmg"
    assert re.fullmatch(pattern, _targets()["downloadMac"])


def test_mac_download_opens_the_steps() -> None:
    # Someone who downloads the Mac app sees how to open it the first time, and can see it again.
    page = _page()
    dialogs = [values for tag, values, _ in page.elements if tag == "dialog"]
    assert [values.get("id") for values in dialogs] == ["mac-steps"]
    assert "open" not in dialogs[0], "the steps open from main.js, not with the page"
    again = [values for tag, values, _ in page.elements if "data-mac-steps" in values]
    assert len(again) == 1
    assert "hidden" in again[0], "without JavaScript the button can't open anything"

    script = (SITE / "main.js").read_text(encoding="utf-8")
    assert "querySelectorAll('a[data-link=\"downloadMac\"]')" in script
    assert 'querySelector("#mac-steps")' in script


def test_repository_links_follow_config() -> None:
    # "Issues" and "MIT License" aren't marked, so a new `repo` in config.js must still be
    # copied to them by hand: fail until it is.
    repo = _targets()["repo"]
    github = [link for link in _page().links if "//github.com/" in link.href]

    assert {"Issues", "MIT License"} <= {link.name for link in github}
    for link in github:
        assert link.href == repo or link.href.startswith((f"{repo}/", f"{repo}#")), (
            f'"{link.name}" points at {link.href}, outside {repo}'
        )
    assert (ROOT / "LICENSE").is_file()
    assert (ROOT / "docs/user/windows-app.md").is_file()
    assert (ROOT / "docs/user/mac-app.md").is_file()


def test_run_from_source_opens_a_readme_heading() -> None:
    # "run it from source" opens `<repo>#getting-started`; GitHub makes that anchor from the
    # README's "Getting started" heading.
    anchor = _targets()["source"].split("#", 1)[1]
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    headings = re.findall(r"^#{1,6}\s+(.+?)\s*$", readme, flags=re.MULTILINE)

    assert anchor in {re.sub(r"[^a-z0-9 -]", "", h.lower()).replace(" ", "-") for h in headings}


def test_main_js_sets_every_kind_of_marked_link() -> None:
    # A marker main.js doesn't know is silently left alone, so config.js would stop reaching it.
    script = (SITE / "main.js").read_text(encoding="utf-8")
    block = re.search(r"const targets = \{(.*?)\n  \};", script, flags=re.DOTALL)
    assert block, "main.js has no `targets` table"
    known = set(re.findall(r"^\s*(\w+)\b", block.group(1), flags=re.MULTILINE))

    assert {link.marker for link in _page().links if link.marker} <= known
    assert set(_targets()) == known


def _local_references(page: _Page) -> list[str]:
    """Every file of the site the page names: scripts, styles, pictures, videos and the font."""
    found: list[str] = []
    for tag, values, _ in page.elements:
        for name in ("src", "poster", "href", "srcset"):
            value = values.get(name)
            if not value or (name == "href" and tag != "link"):
                continue
            found.extend(part.split()[0] for part in value.split(",") if part.strip())
    return [ref for ref in found if "://" not in ref and not ref.startswith(("#", "data:"))]


def test_every_file_the_page_names_exists() -> None:
    page = _page()
    references = _local_references(page)
    # main.js plays these two as well; the stylesheet loads the font.
    references += [f"{base}.{ext}" for base in page.walkthroughs for ext in ("webm", "mp4")]
    css = (SITE / "styles.css").read_text(encoding="utf-8")
    references += re.findall(r'url\("([^")]+)"\)', css)

    assert len(references) > 20
    missing = sorted({ref for ref in references if not (SITE / ref).is_file()})
    assert not missing, f"site/ has no {missing}"


def test_social_preview_points_at_a_file_of_the_site() -> None:
    # The Open Graph image must be an absolute URL, and it has to be this page's own picture.
    metas = {
        values.get("property"): values.get("content") or ""
        for tag, values, _ in _page().elements
        if tag == "meta" and values.get("property")
    }
    canonical = [
        values.get("href") or ""
        for tag, values, _ in _page().elements
        if tag == "link" and values.get("rel") == "canonical"
    ]
    assert len(canonical) == 1
    assert canonical[0].endswith("/")

    assert metas["og:url"] == canonical[0]
    assert metas["og:image"].startswith(canonical[0])
    assert (SITE / metas["og:image"].removeprefix(canonical[0])).is_file()
    assert metas["og:image:alt"]


def test_in_page_links_and_labels_resolve() -> None:
    page = _page()
    ids = [values["id"] for _, values, _ in page.elements if values.get("id")]
    assert len(ids) == len(set(ids)), "duplicate ids"

    for link in page.links:
        if link.href.startswith("#"):
            assert link.href[1:] in ids, f'"{link.name}" jumps to {link.href}, which is not there'
    for tag, values, _ in page.elements:
        labelled_by = values.get("aria-labelledby")
        if labelled_by:
            assert labelled_by in ids, f"<{tag}> is labelled by a missing #{labelled_by}"


def test_pictures_and_controls_have_names() -> None:
    # Every picture says what it shows (only the one inside the hidden second link to the
    # sample is decorative), and every link and button has a name a screen reader can say.
    page = _page()
    pictures = [values for tag, values, _ in page.elements if tag == "img"]
    assert len(pictures) > 10
    for values in pictures:
        assert "alt" in values, f"{values.get('src')} has no alt"
        assert "width" in values, f"{values.get('src')} has no width"
        assert "height" in values, f"{values.get('src')} has no height"
    assert [v.get("src") for v in pictures if not v.get("alt")] == ["assets/shot-try.webp"]

    for link in page.links:
        hidden = (link.where, link.name, link.marker) == ("try", "", "sample")
        assert link.name or hidden, f"a link to {link.href} has no name"
    for tag, values, _ in page.elements:
        if tag in ("button", "video") or (tag == "svg" and values.get("role") == "img"):
            assert values.get("aria-label"), f"a <{tag}> has no aria-label"
        if tag == "section":
            assert values.get("aria-labelledby") or values.get("aria-label"), (
                f"section {values.get('id')!r} has no accessible name"
            )
        if values.get("aria-hidden") == "true" and tag in ("a", "button"):
            assert values.get("tabindex") == "-1", f"a hidden <{tag}> is still in the tab order"
        if values.get("target") == "_blank":
            assert "noopener" in (values.get("rel") or ""), "target=_blank needs rel=noopener"


def _image_size(path: Path) -> tuple[int, int]:
    """Read (width, height) from a PNG or WebP file header."""
    data = path.read_bytes()
    if path.suffix == ".png":
        assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path.name} is not a valid PNG"
        width, height = struct.unpack(">II", data[16:24])
        return width, height
    if path.suffix == ".webp":
        assert data[:4] == b"RIFF", f"{path.name} is not a valid WebP"
        assert data[8:12] == b"WEBP", f"{path.name} is not a valid WebP"
        chunk = data[12:16]
        if chunk == b"VP8X":
            return (
                1 + int.from_bytes(data[24:27], "little"),
                1 + int.from_bytes(data[27:30], "little"),
            )
        if chunk == b"VP8L":
            bits = int.from_bytes(data[21:25], "little")
            return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
        if chunk == b"VP8 ":
            return (
                struct.unpack("<H", data[26:28])[0] & 0x3FFF,
                struct.unpack("<H", data[28:30])[0] & 0x3FFF,
            )
    raise AssertionError(f"unsupported image format for {path.name}")


def test_image_dimensions_match_files() -> None:
    page = _page()
    checked = 0
    for tag, values, _ in page.elements:
        if tag not in ("img", "source"):
            continue
        ref = values.get("src") or (values.get("srcset") or "").split()[0]
        if not ref or Path(ref).suffix not in (".png", ".webp"):
            continue
        width = int(values["width"] or "0")
        height = int(values["height"] or "0")
        assert _image_size(SITE / ref) == (width, height), f"{ref} size does not match markup"
        checked += 1

    metas = {
        values.get("property"): values.get("content") or ""
        for tag, values, _ in page.elements
        if tag == "meta" and values.get("property")
    }
    assert _image_size(SITE / "assets/og.png") == (
        int(metas["og:image:width"]),
        int(metas["og:image:height"]),
    )
    assert checked >= 12


def test_main_js_handles_visibility_and_reduced_motion() -> None:
    script = (SITE / "main.js").read_text(encoding="utf-8")
    demo = re.search(
        r'const video = document\.querySelector\("video\[data-autoplay\]"\);(.*?)\n\}\)\(\);',
        script,
        flags=re.DOTALL,
    )
    assert demo, "main.js has no demo autoplay block"
    sync_fn = re.search(r"const sync = \(\) => \{(.*?)\n  \};", demo.group(1), flags=re.DOTALL)
    assert sync_fn, "demo autoplay block has no sync function"
    assert 'document.visibilityState === "visible"' in sync_fn.group(1)
    assert 'document.addEventListener("visibilitychange", sync);' in demo.group(1)

    for label in ("data-loop", "data-walkthrough"):
        pos = script.index(label)
        block = script[pos : script.index("\n})();", pos)]
        change = re.search(
            r'reduceMotion\.addEventListener\("change", \(\) => \{(.*?)\n  \}\);',
            block,
            flags=re.DOTALL,
        )
        assert change, f"{label} block has no reduced-motion change handler"
        assert "else if (stopped)" in change.group(1)
        assert "showToggle();" in change.group(1)
