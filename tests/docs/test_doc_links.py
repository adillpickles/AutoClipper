"""Check that relative Markdown links in tracked docs point to real files and anchors."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

LINK_RE = re.compile(r"\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
HEADING_RE = re.compile(r"^#{1,6}\s+(.*)$")
EXPLICIT_ANCHOR_RE = re.compile(r"<a\s+(?:id|name)=\"([^\"]+)\"", re.IGNORECASE)

SKIP_PREFIXES = ("http:", "https:", "mailto:", "<")

# Link targets to ignore, by repo-relative POSIX path of the file they're in. Empty for now.
ALLOWED_BROKEN_LINKS: dict[str, set[str]] = {}


def tracked_markdown_files() -> list[str]:
    result = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "ls-files", "-z", "*.md"],
        check=True,
        capture_output=True,
        timeout=30,
    )
    names = result.stdout.decode("utf-8").split("\0")
    return sorted(name for name in names if name)


def strip_inline_code(line: str) -> str:
    """Replace inline code spans with spaces so links inside them are ignored."""
    out: list[str] = []
    i = 0
    length = len(line)
    while i < length:
        char = line[i]
        if char != "`":
            out.append(char)
            i += 1
            continue
        run = 0
        while i + run < length and line[i + run] == "`":
            run += 1
        close = i + run
        while close < length:
            if line[close] != "`":
                close += 1
                continue
            close_run = 0
            while close + close_run < length and line[close + close_run] == "`":
                close_run += 1
            if close_run == run:
                out.append(" " * (close + close_run - i))
                i = close + close_run
                break
            close += close_run
        else:
            out.append(line[i : i + run])
            i += run
    return "".join(out)


def iter_markdown_lines(text: str) -> list[tuple[int, str]]:
    """Return (line number, text) pairs outside fenced code blocks."""
    lines: list[tuple[int, str]] = []
    fence: str | None = None
    for number, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.lstrip()
        if stripped.startswith(("```", "~~~")):
            marker = stripped[:3]
            if fence is None:
                fence = marker
            elif fence == marker:
                fence = None
            continue
        if fence is None:
            lines.append((number, raw))
    return lines


def github_slug(heading: str) -> str:
    lowered = heading.strip().lower()
    kept = "".join(char for char in lowered if char.isalnum() or char in {" ", "-", "_"})
    return kept.replace(" ", "-")


def anchors_for(text: str) -> set[str]:
    anchors: set[str] = set()
    seen: dict[str, int] = {}
    for _, line in iter_markdown_lines(text):
        for explicit in EXPLICIT_ANCHOR_RE.findall(line):
            anchors.add(explicit)
        match = HEADING_RE.match(line)
        if match is None:
            continue
        slug = github_slug(match.group(1))
        count = seen.get(slug, 0)
        seen[slug] = count + 1
        anchors.add(slug if count == 0 else f"{slug}-{count}")
    return anchors


def broken_links(rel_path: str) -> tuple[int, list[str]]:
    file_path = REPO_ROOT / rel_path
    text = file_path.read_text(encoding="utf-8")
    allowed = ALLOWED_BROKEN_LINKS.get(rel_path, set())
    anchor_cache: dict[Path, set[str]] = {}
    checked = 0
    broken: list[str] = []

    for number, raw in iter_markdown_lines(text):
        line = strip_inline_code(raw)
        for target in LINK_RE.findall(line):
            if target.lower().startswith(SKIP_PREFIXES) or target in allowed:
                continue
            checked += 1
            path_part, _, anchor = target.partition("#")
            if path_part == "":
                resolved = file_path
            elif path_part.startswith("/"):
                resolved = REPO_ROOT / path_part.lstrip("/")
            else:
                resolved = file_path.parent / path_part
            if not resolved.exists():
                broken.append(f"{number}: {target}")
                continue
            if not anchor or resolved.is_dir():
                continue
            if resolved.suffix.lower() != ".md":
                continue
            resolved = resolved.resolve()
            if resolved not in anchor_cache:
                anchor_cache[resolved] = anchors_for(resolved.read_text(encoding="utf-8"))
            if anchor not in anchor_cache[resolved]:
                broken.append(f"{number}: {target}")
    return checked, broken


FILES = tracked_markdown_files()


@pytest.mark.parametrize("rel_path", FILES)
def test_doc_links(rel_path: str) -> None:
    _, broken = broken_links(rel_path)
    assert not broken, f"{rel_path}: broken links: {broken}"
