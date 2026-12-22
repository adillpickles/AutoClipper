"""Check that every `autoclipper <subcommand> ... --flag` shown in the docs is real.

Markdown code blocks and inline code spans across the tracked docs are scanned for `autoclipper`
invocations. Each one's subcommand and `--` flags must exist on the Typer app, so a renamed
command or option can't quietly leave stale examples behind.
"""

import re
import shlex
import subprocess
from pathlib import Path
from typing import Any

import pytest
import typer

from autoclipper.cli import app

REPO_ROOT = Path(__file__).resolve().parents[1]

# (subcommand, flag) pairs in the docs that aren't checkable here; an empty flag allows a whole
# subcommand. Empty for now.
ALLOWLIST: set[tuple[str, str]] = set()

INLINE_CODE = re.compile(r"`([^`\n]+)`")
FENCE = re.compile(r"^\s*(```|~~~)")
COMMAND_START = re.compile(r"\bautoclipper\s+[A-Za-z0-9]")
FLAG = re.compile(r"--[A-Za-z][A-Za-z0-9-]*")


def _tracked_markdown_files() -> list[str]:
    result = subprocess.run(
        ["git", "ls-files", "*.md"],
        cwd=REPO_ROOT,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return [
        line
        for line in result.stdout.splitlines()
        if line and not line.startswith("notes/") and "/node_modules/" not in line
    ]


def _code_pieces(lines: list[str]) -> list[tuple[int, str]]:
    """Yield `(line_number, code_text)` for fenced code lines and inline code spans."""
    pieces: list[tuple[int, str]] = []
    in_fence = False
    for line_number, line in enumerate(lines, start=1):
        if FENCE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            pieces.append((line_number, line))
        else:
            pieces.extend((line_number, span) for span in INLINE_CODE.findall(line))
    return pieces


def _parse_invocation(piece: str) -> tuple[str, list[str]] | None:
    """Return `(subcommand, flags)` for the `autoclipper` call starting at the piece's start."""
    try:
        tokens = shlex.split(piece)
    except ValueError:
        return None
    # Drop trailing shell comments from fenced code examples (a lone `#`, not `#RRGGBB` values).
    for index, token in enumerate(tokens):
        if token == "#":
            tokens = tokens[:index]
            break
    try:
        autoclipper_index = tokens.index("autoclipper")
        subcommand = tokens[autoclipper_index + 1]
    except (ValueError, IndexError):
        return None
    # Examples use `[--flag ...]` for optional arguments, and backtick-quoted examples in tree
    # diagrams leave trailing punctuation on the token.
    subcommand = re.sub(r"[^A-Za-z0-9-]+$", "", subcommand.lstrip("`[("))
    if not subcommand or subcommand.startswith(("-", "<")) or subcommand == "...":
        return None
    flags: list[str] = []
    for token in tokens[autoclipper_index + 2 :]:
        token = token.lstrip("`[(|")
        if not token.startswith("--"):
            continue
        flag = re.sub(r"[^A-Za-z0-9-]+$", "", token.split("=", 1)[0])
        if flag == "--help" or "<" in flag:
            continue
        if FLAG.fullmatch(flag):
            flags.append(flag)
    return subcommand, flags


def _documented_invocations() -> list[tuple[str, int, str, list[str]]]:
    invocations: list[tuple[str, int, str, list[str]]] = []
    for relative_path in _tracked_markdown_files():
        lines = (REPO_ROOT / relative_path).read_text(encoding="utf-8").splitlines()
        for line_number, piece in _code_pieces(lines):
            if not COMMAND_START.search(piece):
                continue
            matches = list(COMMAND_START.finditer(piece))
            for position, match in enumerate(matches):
                end = matches[position + 1].start() if position + 1 < len(matches) else len(piece)
                parsed = _parse_invocation(piece[match.start() : end])
                if parsed is None:
                    continue
                subcommand, flags = parsed
                invocations.append((relative_path, line_number, subcommand, flags))
    return invocations


def _cli_options() -> tuple[dict[str, set[str]], set[str]]:
    root = typer.main.get_command(app)
    commands: dict[str, Any] = root.commands  # type: ignore[attr-defined]
    options: dict[str, set[str]] = {}
    for name, command in commands.items():
        opts: set[str] = set()
        for param in command.params:
            opts.update(param.opts)
            opts.update(getattr(param, "secondary_opts", ()))
        options[name] = opts
    global_opts: set[str] = {"--help"}
    for param in root.params:
        global_opts.update(param.opts)
        global_opts.update(getattr(param, "secondary_opts", ()))
    return options, global_opts


OPTIONS, GLOBAL_OPTIONS = _cli_options()
INVOCATIONS = _documented_invocations()


def test_documentation_has_autoclipper_invocations() -> None:
    assert INVOCATIONS, "expected the docs to show autoclipper commands"


@pytest.mark.parametrize(
    ("relative_path", "line_number", "subcommand", "flags"),
    INVOCATIONS,
    ids=[f"{index} {path}:{line} {sub}" for index, (path, line, sub, _) in enumerate(INVOCATIONS)],
)
def test_documented_autoclipper_invocation_exists(
    relative_path: str, line_number: int, subcommand: str, flags: list[str]
) -> None:
    where = f"{relative_path}:{line_number}"
    if (subcommand, "") in ALLOWLIST:
        return
    assert subcommand in OPTIONS, (
        f"{where}: unknown autoclipper subcommand {subcommand!r}; "
        f"known: {', '.join(sorted(OPTIONS))}"
    )
    allowed_for_command = OPTIONS[subcommand] | GLOBAL_OPTIONS
    for flag in flags:
        if (subcommand, flag) in ALLOWLIST:
            continue
        assert flag in allowed_for_command, (
            f"{where}: `autoclipper {subcommand}` has no option {flag!r}; "
            f"known: {', '.join(sorted(allowed_for_command))}"
        )
