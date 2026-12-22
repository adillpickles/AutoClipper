"""Durable SQLite index for analysis jobs and renders (docs/architecture/api-contract.md § 9.3).

SQLite (stdlib `sqlite3`, WAL mode) was chosen over a JSON-lines log because multiple worker
threads (analysis, render, fetch) and HTTP request threads update jobs and renders concurrently,
and transactional upserts avoid rewriting the whole store or truncating partial lines on a crash.
Databases confirmed to be corrupt or structurally incomplete are quarantined aside and recreated on
startup; individual corrupt rows are logged and skipped rather than crashing the server.
"""

import contextlib
import json
import logging
import math
import secrets
import sqlite3
import threading
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from itertools import batched
from pathlib import Path
from typing import Final, Literal, cast

from pydantic import ValidationError

from autoclipper.analysis import AnalysisResult, AnalysisWarning
from autoclipper.analyze import plain_warnings
from autoclipper.features.activity import mark_missing_chat
from autoclipper.fsutil import replace_with_retry
from autoclipper.schemas import (
    CAPTION_STYLES,
    LEGACY_BOTTOM_PLACEMENT,
    ApiError,
    CaptionOptions,
    CaptionStyle,
    CreateExportRequest,
    FramedPart,
    HighlightsSegment,
    JobOptions,
    Order,
    Progress,
    State,
)

log = logging.getLogger(__name__)

SCHEMA_VERSION: Final = 2
DEFAULT_DB_NAME: Final = "library.db"
DEFAULT_MOCK_DB_NAME: Final = "library-mock.db"
_VALID_STATES: Final = frozenset({"queued", "running", "done", "failed"})
_VALID_RUNNERS: Final = frozenset({"mock", "pipeline"})
_VALID_RENDER_KINDS: Final = frozenset({"export", "highlights"})
_VALID_ORDERS: Final = frozenset({"chronological", "rank", "custom"})

# SQLite extended/primary error codes that confirm file corruption or non-database content.
_SQLITE_CORRUPT: Final = 11
_SQLITE_NOTADB: Final = 26

_JOBS_COLUMNS: Final = frozenset(
    {
        "job_id",
        "seq",
        "runner",
        "video_id",
        "video_path",
        "state",
        "title",
        "broadcaster_id",
        "broadcaster_display_name",
        "duration_s",
        "thumbnail_url",
        "candidate_count",
        "result_path",
        "progress_json",
        "warnings_json",
        "error_json",
        "created_at",
        "started_at",
        "updated_at",
        "finished_at",
    }
)

_RENDERS_COLUMNS: Final = frozenset(
    {
        "render_id",
        "job_id",
        "kind",
        "video_id",
        "captions",
        "request_json",
        "segments_json",
        "sort_order",
        "state",
        "progress_json",
        "error_json",
        "file_path",
        "filename",
        "duration_s",
        "created_at",
        "started_at",
        "updated_at",
        "finished_at",
    }
)

_DDL: Final = """
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    runner TEXT NOT NULL,
    video_id TEXT NOT NULL,
    video_path TEXT,
    upload_id TEXT,
    state TEXT NOT NULL,
    title TEXT,
    broadcaster_id TEXT,
    broadcaster_display_name TEXT,
    duration_s REAL,
    thumbnail_url TEXT,
    candidate_count INTEGER,
    result_path TEXT,
    progress_json TEXT,
    warnings_json TEXT NOT NULL,
    error_json TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    options_json TEXT,
    broadcaster_login TEXT,
    profile_image_url TEXT,
    renders_tracked INTEGER,
    renders_settled INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs (created_at DESC, seq DESC, job_id DESC);

CREATE TABLE IF NOT EXISTS renders (
    render_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    video_id TEXT NOT NULL,
    captions INTEGER NOT NULL,
    request_json TEXT,
    segments_json TEXT NOT NULL,
    sort_order TEXT NOT NULL,
    state TEXT NOT NULL,
    progress_json TEXT,
    error_json TEXT,
    file_path TEXT,
    filename TEXT,
    layout_key TEXT,
    effective_layout TEXT,
    layout_note TEXT,
    caption_style TEXT,
    caption_options_json TEXT,
    automatic INTEGER,
    framing_json TEXT,
    supersedes TEXT,
    superseded_by TEXT,
    copy_held INTEGER,
    copy_pending INTEGER,
    copied_to TEXT,
    duration_s REAL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY (job_id) REFERENCES jobs (job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_renders_job ON renders (job_id, created_at DESC, render_id DESC);
"""

# App settings (key → JSON value). Created on every open, so stores from before settings existed
# gain the table without a schema version bump that older builds would reject.
_SETTINGS_DDL: Final = (
    "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
)


class _CorruptStoreError(Exception):
    """The SQLite database file is confirmed corrupt or has an incomplete/unsupported schema."""


def _is_corrupt_sqlite_error(exc: sqlite3.DatabaseError) -> bool:
    """Return True only when `exc` confirms corruption rather than a transient I/O error."""
    if isinstance(exc, sqlite3.OperationalError):
        msg = str(exc).lower()
        return "not a database" in msg or "malformed" in msg
    code = getattr(exc, "sqlite_errorcode", None)
    if code is not None and (code & 0xFF) in (_SQLITE_CORRUPT, _SQLITE_NOTADB):
        return True
    msg = str(exc).lower()
    return "not a database" in msg or "malformed" in msg or "corrupt" in msg


@dataclass(frozen=True, slots=True)
class StoredJobRecord:
    """One persisted analysis job row."""

    job_id: str
    seq: int
    video_id: str
    video_path: str | None
    state: State
    title: str | None
    broadcaster_id: str | None
    broadcaster_display_name: str | None
    duration_s: float | None
    thumbnail_url: str | None
    candidate_count: int | None
    result_path: Path | None
    progress: Progress | None
    warnings: tuple[AnalysisWarning, ...]
    error: ApiError | None
    created_at: datetime
    started_at: datetime | None
    updated_at: datetime
    finished_at: datetime | None
    runner: Literal["mock", "pipeline"] = "mock"
    upload_id: str | None = None
    # #259; jobs saved before it have the defaults and no login or avatar.
    options: JobOptions = field(default_factory=JobOptions)
    broadcaster_login: str | None = None
    profile_image_url: str | None = None
    # Finished under #302 or later, so its automatic renders are marked (`automatic`); jobs
    # finished before it read as False and report no `automatic_renders`.
    renders_tracked: bool = False
    # Whether its automatic clips were settled (#313): None for jobs from before it (never
    # settled), False while the settle pass is still to run, True once it has.
    renders_settled: bool | None = None


@dataclass(frozen=True, slots=True)
class StoredRenderRecord:
    """One persisted export or highlights render row."""

    render_id: str
    job_id: str
    kind: Literal["export", "highlights"]
    video_id: str
    captions: bool
    request: CreateExportRequest | None
    segments: tuple[HighlightsSegment, ...]
    order: Order
    state: State
    progress: Progress | None
    error: ApiError | None
    file: Path | None
    duration_s: float | None
    created_at: datetime
    started_at: datetime | None
    updated_at: datetime
    finished_at: datetime | None
    filename: str | None = None
    # What an export's layout resolved from (service `_layout_key`, #191); None before #191.
    layout_key: str | None = None
    # How a stacked export fell back, if it did (#218); None otherwise and before #218.
    effective_layout: str | None = None
    layout_note: str | None = None
    # A highlights video's caption style (#259); exports keep theirs in `request`.
    caption_style: CaptionStyle | None = None
    # A highlights video's caption options (#302); exports keep theirs in `request`.
    caption_options: CaptionOptions | None = None
    # Queued by its job when the job finished (§ 6.1a), whatever its queue priority now.
    automatic: bool = False
    # How an export was framed (#313): see `RenderFraming`. None before #313 and for
    # highlights videos.
    framing: "RenderFraming | None" = None
    # A re-render of a clip whose framing changed (#313): the render it replaces, and on the
    # replaced (or a failed replacement) the render that stands instead of it.
    supersedes: str | None = None
    superseded_by: str | None = None
    # Its copy into the output folder waits for its job's settle pass (#313); whether a copy
    # was queued and is still to be made (survives a restart, § 9.9); and where its copy was
    # saved, so a render replacing it saves its copy over that file. False and None before #313.
    copy_held: bool = False
    copy_pending: bool = False
    copied_to: Path | None = None


@dataclass(frozen=True, slots=True)
class RenderFraming:
    """How a finished export was framed (#313), saved so reuse and the API survive a restart.

    Attributes:
        fingerprint: `autoclipper.export.reframe.layout_fingerprint` of the layout the render
            encoded; reuse compares it with the layout a new request would get.
        note_kind: What the export's `layout_note` is about (§ 6.2 `layout_note_kind`).
        parts: The parts a clip framed part by part showed, in VOD seconds.
        remembered: ``vod`` or ``channel`` when its facecam came from the facecam memory.
        layout: `autoclipper.export.clip.layout_signature` of the encoded layout, so reuse can
            tell a shift a viewer would see from one they wouldn't (`layouts_close`).
        facecam_source: Where its facecam box came from (`ClipFraming.facecam_source`:
            ``detected``, ``estimated``, ``preset`` or ``configured``), or None when it showed
            none or was saved before this was kept. A box that was only estimated or a preset
            gives way to one found in the clip or remembered (`_framing_matches`).
        followed: Whether its crop followed the people in it (`FollowLayout`; `layout` and
            `fingerprint` are then its base's). None when it wasn't asked to: a clip saved
            before following existed, or another export of one, which keeps its framing.
    """

    fingerprint: str | None = None
    note_kind: str | None = None
    parts: tuple[FramedPart, ...] | None = None
    remembered: Literal["vod", "channel"] | None = None
    layout: object = None
    facecam_source: str | None = None
    followed: bool | None = None

    def to_json(self) -> str:
        """The framing as saved in the ``framing_json`` column."""
        return json.dumps(
            {
                "fingerprint": self.fingerprint,
                "note_kind": self.note_kind,
                "parts": None
                if self.parts is None
                else [part.model_dump(mode="json") for part in self.parts],
                "remembered": self.remembered,
                "layout": self.layout,
                "facecam_source": self.facecam_source,
                "followed": self.followed,
            },
            separators=(",", ":"),
        )

    @classmethod
    def from_json(cls, raw: object) -> "RenderFraming | None":
        """A saved framing, or None for NULL or one that can't be read (it's only a hint)."""
        if raw is None:
            return None
        try:
            data = json.loads(raw) if isinstance(raw, str) else None
            if not isinstance(data, dict):
                raise ValueError("framing_json must be a JSON object")
            parts = data.get("parts")
            remembered = data.get("remembered")
            followed = data.get("followed")
            return cls(
                fingerprint=_parse_opt_str(data.get("fingerprint"), "fingerprint"),
                note_kind=_parse_opt_str(data.get("note_kind"), "note_kind"),
                parts=None
                if parts is None
                else tuple(FramedPart.model_validate(part) for part in parts),
                remembered=remembered if remembered in ("vod", "channel") else None,
                layout=data.get("layout"),
                facecam_source=_parse_opt_str(data.get("facecam_source"), "facecam_source"),
                followed=followed if isinstance(followed, bool) else None,
            )
        except (ValueError, TypeError) as exc:
            log.warning("ignoring an unreadable saved framing: %s", exc)
            return None


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _parse_dt(raw: object) -> datetime:
    if not isinstance(raw, str):
        raise ValueError("timestamp must be a string")
    parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("timestamp must be timezone-aware")
    return parsed.astimezone(UTC)


def _parse_opt_dt(raw: object) -> datetime | None:
    return None if raw is None else _parse_dt(raw)


def _parse_opt_str(raw: object, name: str) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"{name} must be a string or null")
    return raw


def _parse_opt_finite_float(raw: object, name: str, *, allow_zero: bool) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int | float):
        raise ValueError(f"{name} must be a number or null")
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError(f"{name} must be finite")
    if allow_zero:
        if value < 0:
            raise ValueError(f"{name} must be non-negative")
    elif value <= 0:
        raise ValueError(f"{name} must be positive")
    return value


def _parse_opt_non_negative_int(raw: object, name: str) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise ValueError(f"{name} must be an integer or null")
    if raw < 0:
        raise ValueError(f"{name} must be non-negative")
    return raw


def _encode_path(path: Path | None) -> str | None:
    if path is None:
        return None
    return str(path.resolve())


def _parse_opt_path(raw: object, base_dir: Path) -> Path | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw:
        raise ValueError("path must be a non-empty string or null")
    path = Path(raw)
    return path if path.is_absolute() else (base_dir / path).resolve()


def write_result_json(path: Path, result: AnalysisResult) -> None:
    """Atomically write an `AnalysisResult` JSON file to `path`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.stem}.{secrets.token_hex(4)}.part")
    try:
        partial.write_text(result.model_dump_json(indent=2) + "\n", encoding="utf-8", newline="\n")
        replace_with_retry(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def read_result_json(path: Path) -> AnalysisResult | None:
    """Load and validate an `AnalysisResult` JSON file, or return None if missing or corrupt.

    Chat a partial download lost is marked missing, not quiet, with the ``chat_partly_missing``
    warning, in results saved before #304 (`mark_missing_chat`), and warnings saved before #299
    are read in today's plain sentences (`plain_warnings`); the file isn't rewritten. The
    caller keeps its job's warnings equal to the result's (api-contract.md § 4.5).
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError) as exc:
        log.warning("couldn't read analysis result path=%s: %s", path, exc)
        return None
    try:
        result = AnalysisResult.model_validate_json(text)
    except (ValidationError, ValueError) as exc:
        log.warning("corrupt analysis result JSON path=%s: %s", path, exc)
        return None
    try:
        result = mark_missing_chat(result)
    except Exception:  # a nicety on top of a valid result: never lose the result over it
        log.warning("couldn't check saved chat for lost stretches path=%s", path, exc_info=True)
    plain = plain_warnings(result.warnings)
    return result if plain == result.warnings else result.model_copy(update={"warnings": plain})


class JobStore:
    """Thread-safe SQLite store for jobs and renders under the artifacts directory."""

    def __init__(self, path: Path) -> None:
        self.path = path.resolve()
        self._lock = threading.Lock()
        self._conn = self._open_or_recover()

    def _open_or_recover(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            return self._open_and_verify()
        except _CorruptStoreError as exc:
            log.warning(
                "job store is corrupt or incomplete path=%s error=%s; quarantining and starting "
                "fresh",
                self.path,
                exc,
            )
            self._quarantine_corrupt_files()
            return self._open_and_verify()
        except sqlite3.DatabaseError as exc:
            if not _is_corrupt_sqlite_error(exc):
                raise
            log.warning(
                "job store is corrupt path=%s error=%s; quarantining and starting fresh",
                self.path,
                exc,
            )
            self._quarantine_corrupt_files()
            return self._open_and_verify()

    def _open_and_verify(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            check_row = conn.execute("PRAGMA quick_check").fetchone()
            if check_row is None or check_row[0] != "ok":
                raise _CorruptStoreError(
                    f"integrity check failed: {None if check_row is None else check_row[0]}"
                )
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("PRAGMA foreign_keys=ON")
            version_row = conn.execute("PRAGMA user_version").fetchone()
            user_version = int(version_row[0]) if version_row is not None else 0
            if user_version == 0:
                conn.executescript(_DDL)
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                conn.commit()
            elif user_version == 1:
                existing_tables = {
                    str(row[0])
                    for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
                if "renders" in existing_tables:
                    cols = {str(row["name"]) for row in conn.execute("PRAGMA table_info(renders)")}
                    if "filename" not in cols:
                        conn.execute("ALTER TABLE renders ADD COLUMN filename TEXT")
                    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                    conn.commit()
            elif user_version != SCHEMA_VERSION:
                raise _CorruptStoreError(f"unsupported job store schema version {user_version}")
            self._verify_tables(conn)
            job_cols = {str(row["name"]) for row in conn.execute("PRAGMA table_info(jobs)")}
            if "upload_id" not in job_cols:
                conn.execute("ALTER TABLE jobs ADD COLUMN upload_id TEXT")
                conn.commit()
            # Renders from before #191 have no layout fingerprint; their rows read it as NULL.
            render_cols = {str(row["name"]) for row in conn.execute("PRAGMA table_info(renders)")}
            if "layout_key" not in render_cols:
                conn.execute("ALTER TABLE renders ADD COLUMN layout_key TEXT")
                conn.commit()
            # Renders from before #218 have no layout fallback note; their rows read it as NULL.
            for column in ("effective_layout", "layout_note"):
                if column not in render_cols:
                    conn.execute(f"ALTER TABLE renders ADD COLUMN {column} TEXT")
                    conn.commit()
            # Jobs and highlights from before #259 have no options, avatar or caption style;
            # their rows read them as NULL, which loads as the defaults.
            for column in ("options_json", "broadcaster_login", "profile_image_url"):
                if column not in job_cols:
                    conn.execute(f"ALTER TABLE jobs ADD COLUMN {column} TEXT")
                    conn.commit()
            # Jobs from before #302 read NULL: their automatic renders weren't marked.
            if "renders_tracked" not in job_cols:
                conn.execute("ALTER TABLE jobs ADD COLUMN renders_tracked INTEGER")
                conn.commit()
            if "caption_style" not in render_cols:
                conn.execute("ALTER TABLE renders ADD COLUMN caption_style TEXT")
                conn.commit()
            # Renders from before #302 have no caption options and aren't marked automatic;
            # their rows read both as NULL: the style's own look, and not automatic.
            for column, kind in (("caption_options_json", "TEXT"), ("automatic", "INTEGER")):
                if column not in render_cols:
                    conn.execute(f"ALTER TABLE renders ADD COLUMN {column} {kind}")
                    conn.commit()
            # Renders from before #313 have no saved framing; their rows read it as NULL, so a
            # facecam layout's render without a layout fingerprint renders again once. They
            # neither replace nor were replaced by another render, hold no copy for the output
            # folder and have no copy known there, and their jobs read `renders_settled` as
            # NULL: never settled.
            for column, kind in (
                ("framing_json", "TEXT"),
                ("supersedes", "TEXT"),
                ("superseded_by", "TEXT"),
                ("copy_held", "INTEGER"),
                ("copy_pending", "INTEGER"),
                ("copied_to", "TEXT"),
            ):
                if column not in render_cols:
                    conn.execute(f"ALTER TABLE renders ADD COLUMN {column} {kind}")
                    conn.commit()
            if "renders_settled" not in job_cols:
                conn.execute("ALTER TABLE jobs ADD COLUMN renders_settled INTEGER")
                conn.commit()
            conn.execute(_SETTINGS_DDL)
            conn.commit()
            return conn
        except Exception:
            with contextlib.suppress(Exception):
                conn.close()
            raise

    @staticmethod
    def _verify_tables(conn: sqlite3.Connection) -> None:
        for table, expected in (("jobs", _JOBS_COLUMNS), ("renders", _RENDERS_COLUMNS)):
            cols = {str(row["name"]) for row in conn.execute(f"PRAGMA table_info({table})")}
            if not expected.issubset(cols):
                missing = sorted(expected - cols)
                raise _CorruptStoreError(f"table {table} is missing columns: {', '.join(missing)}")

    def _quarantine_corrupt_files(self) -> None:
        stamp = datetime.now(tz=UTC).strftime("%Y%m%dT%H%M%SZ")
        suffix = f"corrupt-{stamp}-{secrets.token_hex(4)}"
        if self.path.exists():
            # Never unlink the primary DB if quarantine fails: surface the error instead. Not
            # retried (fsutil, #246): moving a corrupt DB aside isn't a fresh atomic write.
            target = self.path.with_name(f"{self.path.name}.{suffix}")
            self.path.replace(target)
        for sidecar in (Path(f"{self.path}-wal"), Path(f"{self.path}-shm")):
            if not sidecar.exists():
                continue
            target = sidecar.with_name(f"{sidecar.name}.{suffix}")
            with contextlib.suppress(OSError):
                sidecar.replace(target)

    def close(self) -> None:
        """Close the SQLite connection and release file handles."""
        with self._lock:
            with contextlib.suppress(sqlite3.DatabaseError):
                self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            self._conn.close()

    def load_all(self) -> tuple[list[StoredJobRecord], list[StoredRenderRecord]]:
        """Load all valid job and render rows, skipping any individually corrupt rows."""
        base_dir = self.path.parent
        with self._lock:
            job_rows = self._conn.execute(
                "SELECT * FROM jobs ORDER BY seq ASC, created_at ASC, job_id ASC"
            ).fetchall()
            render_rows = self._conn.execute(
                "SELECT * FROM renders ORDER BY created_at ASC, render_id ASC"
            ).fetchall()

        jobs: list[StoredJobRecord] = []
        valid_job_ids: set[str] = set()
        for row in job_rows:
            try:
                record = _row_to_job(row, base_dir)
            except Exception as exc:
                log.warning("skipping corrupt job row job_id=%r: %s", row["job_id"], exc)
                continue
            jobs.append(record)
            valid_job_ids.add(record.job_id)

        renders: list[StoredRenderRecord] = []
        for row in render_rows:
            try:
                render = _row_to_render(row, base_dir)
            except Exception as exc:
                log.warning("skipping corrupt render row render_id=%r: %s", row["render_id"], exc)
                continue
            if render.job_id not in valid_job_ids:
                log.warning(
                    "skipping orphan render row render_id=%s job_id=%s",
                    render.render_id,
                    render.job_id,
                )
                continue
            renders.append(render)

        return jobs, renders

    def render_ids_for_jobs(self, job_ids: Sequence[str]) -> list[str]:
        """Look up child renders through the job index, in bounded SQL batches."""
        with self._lock:
            return [
                row["render_id"]
                for batch in batched(job_ids, 100)
                for row in self._conn.execute(
                    "SELECT render_id FROM renders WHERE job_id IN ("
                    + ", ".join("?" for _ in batch)
                    + ")",
                    batch,
                )
            ]

    def upsert_job(self, record: StoredJobRecord) -> None:
        """Insert or update one job record atomically."""
        warnings_json = json.dumps([w.model_dump(mode="json") for w in record.warnings])
        progress_json = record.progress.model_dump_json() if record.progress is not None else None
        error_json = record.error.model_dump_json() if record.error is not None else None
        params = (
            record.job_id,
            record.seq,
            record.runner,
            record.video_id,
            record.video_path,
            record.upload_id,
            record.state,
            record.title,
            record.broadcaster_id,
            record.broadcaster_display_name,
            record.duration_s,
            record.thumbnail_url,
            record.candidate_count,
            _encode_path(record.result_path),
            progress_json,
            warnings_json,
            error_json,
            _iso(record.created_at),
            _iso(record.started_at),
            _iso(record.updated_at),
            _iso(record.finished_at),
            _options_json(record.options),
            record.broadcaster_login,
            record.profile_image_url,
            1 if record.renders_tracked else 0,
            None if record.renders_settled is None else int(record.renders_settled),
        )
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO jobs (
                    job_id, seq, runner, video_id, video_path, upload_id, state, title,
                    broadcaster_id, broadcaster_display_name, duration_s, thumbnail_url,
                    candidate_count, result_path, progress_json, warnings_json, error_json,
                    created_at, started_at, updated_at, finished_at, options_json,
                    broadcaster_login, profile_image_url, renders_tracked, renders_settled
                ) VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                )
                ON CONFLICT(job_id) DO UPDATE SET
                    seq = excluded.seq,
                    runner = excluded.runner,
                    video_id = excluded.video_id,
                    video_path = excluded.video_path,
                    upload_id = excluded.upload_id,
                    state = excluded.state,
                    title = excluded.title,
                    broadcaster_id = excluded.broadcaster_id,
                    broadcaster_display_name = excluded.broadcaster_display_name,
                    duration_s = excluded.duration_s,
                    thumbnail_url = excluded.thumbnail_url,
                    candidate_count = excluded.candidate_count,
                    result_path = excluded.result_path,
                    progress_json = excluded.progress_json,
                    warnings_json = excluded.warnings_json,
                    error_json = excluded.error_json,
                    created_at = excluded.created_at,
                    started_at = excluded.started_at,
                    updated_at = excluded.updated_at,
                    finished_at = excluded.finished_at,
                    options_json = excluded.options_json,
                    broadcaster_login = excluded.broadcaster_login,
                    profile_image_url = excluded.profile_image_url,
                    renders_tracked = excluded.renders_tracked,
                    renders_settled = excluded.renders_settled
                """,
                params,
            )

    def upsert_render(self, record: StoredRenderRecord) -> None:
        """Insert or update one export or highlights render record atomically."""
        request_json = _export_request_json(record.request)
        caption_options_json = (
            record.caption_options.model_dump_json() if record.caption_options is not None else None
        )
        segments_json = json.dumps([s.model_dump(mode="json") for s in record.segments])
        progress_json = record.progress.model_dump_json() if record.progress is not None else None
        error_json = record.error.model_dump_json() if record.error is not None else None
        params = (
            record.render_id,
            record.job_id,
            record.kind,
            record.video_id,
            1 if record.captions else 0,
            request_json,
            segments_json,
            record.order,
            record.state,
            progress_json,
            error_json,
            _encode_path(record.file),
            record.filename,
            record.layout_key,
            record.effective_layout,
            record.layout_note,
            record.caption_style,
            caption_options_json,
            1 if record.automatic else 0,
            None if record.framing is None else record.framing.to_json(),
            record.supersedes,
            record.superseded_by,
            1 if record.copy_held else 0,
            1 if record.copy_pending else 0,
            # As the copy returned it, not resolved: it's compared with the folder setting.
            None if record.copied_to is None else str(record.copied_to),
            record.duration_s,
            _iso(record.created_at),
            _iso(record.started_at),
            _iso(record.updated_at),
            _iso(record.finished_at),
        )
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO renders (
                    render_id, job_id, kind, video_id, captions, request_json, segments_json,
                    sort_order, state, progress_json, error_json, file_path, filename, layout_key,
                    effective_layout, layout_note, caption_style, caption_options_json,
                    automatic, framing_json, supersedes, superseded_by, copy_held, copy_pending,
                    copied_to, duration_s, created_at, started_at, updated_at, finished_at
                ) VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    ?, ?, ?
                )
                ON CONFLICT(render_id) DO UPDATE SET
                    job_id = excluded.job_id,
                    kind = excluded.kind,
                    video_id = excluded.video_id,
                    captions = excluded.captions,
                    request_json = excluded.request_json,
                    segments_json = excluded.segments_json,
                    sort_order = excluded.sort_order,
                    state = excluded.state,
                    progress_json = excluded.progress_json,
                    error_json = excluded.error_json,
                    file_path = excluded.file_path,
                    filename = excluded.filename,
                    layout_key = excluded.layout_key,
                    effective_layout = excluded.effective_layout,
                    layout_note = excluded.layout_note,
                    caption_style = excluded.caption_style,
                    caption_options_json = excluded.caption_options_json,
                    automatic = excluded.automatic,
                    framing_json = excluded.framing_json,
                    supersedes = excluded.supersedes,
                    superseded_by = excluded.superseded_by,
                    copy_held = excluded.copy_held,
                    copy_pending = excluded.copy_pending,
                    copied_to = excluded.copied_to,
                    duration_s = excluded.duration_s,
                    created_at = excluded.created_at,
                    started_at = excluded.started_at,
                    updated_at = excluded.updated_at,
                    finished_at = excluded.finished_at
                """,
                params,
            )

    def get_setting(self, key: str) -> object | None:
        """The JSON value saved under `key`, or None if unset or unreadable."""
        with self._lock:
            row = self._conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        if row is None:
            return None
        try:
            return json.loads(row["value"])
        except (TypeError, ValueError):
            log.warning("ignoring unreadable setting key=%s", key)
            return None

    def set_setting(self, key: str, value: object | None) -> None:
        """Save `value` (JSON-serializable) under `key`; None removes it."""
        with self._lock, self._conn:
            if value is None:
                self._conn.execute("DELETE FROM settings WHERE key = ?", (key,))
            else:
                self._conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                    (key, json.dumps(value)),
                )

    def delete_job(self, job_id: str) -> bool:
        """Delete a job and (via foreign key cascade) its render rows."""
        with self._lock, self._conn:
            cursor = self._conn.execute("DELETE FROM jobs WHERE job_id = ?", (job_id,))
            return cursor.rowcount > 0

    def delete_renders(self, render_ids: Sequence[str]) -> None:
        """Delete render rows, e.g. queued renders cancelled before they started (#187)."""
        if not render_ids:
            return
        with self._lock, self._conn:
            self._conn.executemany(
                "DELETE FROM renders WHERE render_id = ?",
                [(render_id,) for render_id in render_ids],
            )


def _row_to_job(row: sqlite3.Row, base_dir: Path) -> StoredJobRecord:
    job_id = row["job_id"]
    seq = row["seq"]
    runner = row["runner"]
    video_id = row["video_id"]
    state = row["state"]
    if not isinstance(job_id, str) or not job_id:
        raise ValueError("invalid job_id")
    if isinstance(seq, bool) or not isinstance(seq, int):
        raise ValueError("invalid seq")
    if runner not in _VALID_RUNNERS:
        raise ValueError(f"invalid runner {runner!r}")
    if not isinstance(video_id, str) or not video_id:
        raise ValueError("invalid video_id")
    if state not in _VALID_STATES:
        raise ValueError(f"invalid state {state!r}")
    raw_warnings = json.loads(row["warnings_json"])
    if not isinstance(raw_warnings, list):
        raise ValueError("warnings_json must be a JSON array")
    # Warnings saved before #299 are read in today's plain sentences (`plain_warnings`); the
    # row itself isn't rewritten.
    warnings = plain_warnings(AnalysisWarning.model_validate(item) for item in raw_warnings)
    progress = (
        Progress.model_validate_json(row["progress_json"])
        if row["progress_json"] is not None
        else None
    )
    error = (
        ApiError.model_validate_json(row["error_json"]) if row["error_json"] is not None else None
    )
    try:
        raw_upload_id = row["upload_id"]
    except IndexError:
        raw_upload_id = None
    raw_options = _optional_column(row, "options_json")
    options = (
        JobOptions.model_validate_json(raw_options)
        if isinstance(raw_options, str)
        else JobOptions()
    )
    return StoredJobRecord(
        job_id=job_id,
        seq=seq,
        runner=cast(Literal["mock", "pipeline"], runner),
        video_id=video_id,
        video_path=_parse_opt_str(row["video_path"], "video_path"),
        upload_id=_parse_opt_str(raw_upload_id, "upload_id"),
        state=cast(State, state),
        title=_parse_opt_str(row["title"], "title"),
        broadcaster_id=_parse_opt_str(row["broadcaster_id"], "broadcaster_id"),
        broadcaster_display_name=_parse_opt_str(
            row["broadcaster_display_name"], "broadcaster_display_name"
        ),
        duration_s=_parse_opt_finite_float(row["duration_s"], "duration_s", allow_zero=False),
        thumbnail_url=_parse_opt_str(row["thumbnail_url"], "thumbnail_url"),
        candidate_count=_parse_opt_non_negative_int(row["candidate_count"], "candidate_count"),
        result_path=_parse_opt_path(row["result_path"], base_dir),
        progress=progress,
        warnings=warnings,
        error=error,
        created_at=_parse_dt(row["created_at"]),
        started_at=_parse_opt_dt(row["started_at"]),
        updated_at=_parse_dt(row["updated_at"]),
        finished_at=_parse_opt_dt(row["finished_at"]),
        options=options,
        broadcaster_login=_parse_opt_str(
            _optional_column(row, "broadcaster_login"), "broadcaster_login"
        ),
        profile_image_url=_parse_opt_str(
            _optional_column(row, "profile_image_url"), "profile_image_url"
        ),
        renders_tracked=bool(_optional_column(row, "renders_tracked")),
        renders_settled=_optional_flag(_optional_column(row, "renders_settled")),
    )


def _options_json(options: JobOptions) -> str:
    """A job's options as saved: without `caption_options` and `clip_count` when they're null.

    Leaving a null field out keeps rows readable by older builds, whose strict `JobOptions`
    would reject an unknown key and skip the whole job.
    """
    exclude = {
        name
        for name, value in (
            ("caption_options", options.caption_options),
            ("clip_count", options.clip_count),
        )
        if value is None
    }
    return options.model_dump_json(exclude=exclude or None)


def _export_request_json(request: CreateExportRequest | None) -> str | None:
    """An export's request as saved, without a null `caption_options` (see `_options_json`)."""
    if request is None:
        return None
    exclude = {"caption_options"} if request.caption_options is None else None
    return request.model_dump_json(exclude=exclude)


def _parse_caption_options(raw: object) -> CaptionOptions | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError("caption_options_json must be a JSON string or null")
    options = CaptionOptions.model_validate_json(raw)
    return None if options.is_default() else options


LEGACY_PLACEMENT_MARK: Final = ":placement-bottom"
"""Ends the `layout_key` of a render made with the ``bottom`` placement dropped in #353.

Its options now read as the style's own look, which it doesn't show on ``minimal`` or a split
layout, so the service never reuses it for a new request. The mark is saved with the render, so
it stays after the render is saved again without ``bottom``.
"""


def _says_bottom(raw: object, *path: str) -> bool:
    """Whether the saved JSON `raw` has the ``bottom`` placement at `path` (#353)."""
    if not isinstance(raw, str):
        return False
    try:
        value: object = json.loads(raw)
    except ValueError:
        return False
    for key in path:
        if not isinstance(value, dict):
            return False
        value = cast(dict[str, object], value).get(key)
    return value == LEGACY_BOTTOM_PLACEMENT


def _marked_layout_key(row: sqlite3.Row) -> str | None:
    """A render's saved `layout_key`, with `LEGACY_PLACEMENT_MARK` if it rendered ``bottom``.

    Only a captioned render: without captions the options don't count for reuse (§ 6.6a).
    """
    layout_key = _parse_opt_str(row["layout_key"], "layout_key")
    if layout_key is not None and layout_key.endswith(LEGACY_PLACEMENT_MARK):
        return layout_key
    legacy = bool(row["captions"]) and (
        _says_bottom(row["request_json"], "caption_options", "placement")
        or _says_bottom(_optional_column(row, "caption_options_json"), "placement")
    )
    return f"{layout_key or ''}{LEGACY_PLACEMENT_MARK}" if legacy else layout_key


def _optional_flag(raw: object) -> bool | None:
    """A nullable 0/1 column: NULL stays None."""
    return None if raw is None else bool(raw)


def _optional_column(row: sqlite3.Row, name: str) -> object:
    """A column that older stores may lack (they are migrated on open), or None."""
    try:
        return row[name]
    except IndexError:
        return None


def _parse_caption_style(raw: object) -> CaptionStyle | None:
    if raw is None:
        return None
    if raw not in CAPTION_STYLES:
        raise ValueError(f"invalid caption style {raw!r}")
    return cast(CaptionStyle, raw)


def _row_to_render(row: sqlite3.Row, base_dir: Path) -> StoredRenderRecord:
    render_id = row["render_id"]
    job_id = row["job_id"]
    kind = row["kind"]
    video_id = row["video_id"]
    state = row["state"]
    order = row["sort_order"]
    if not isinstance(render_id, str) or not render_id:
        raise ValueError("invalid render_id")
    if not isinstance(job_id, str) or not job_id:
        raise ValueError("invalid job_id")
    if kind not in _VALID_RENDER_KINDS:
        raise ValueError(f"invalid render kind {kind!r}")
    if not isinstance(video_id, str) or not video_id:
        raise ValueError("invalid video_id")
    if state not in _VALID_STATES:
        raise ValueError(f"invalid render state {state!r}")
    if order not in _VALID_ORDERS:
        raise ValueError(f"invalid order {order!r}")
    request = (
        CreateExportRequest.model_validate_json(row["request_json"])
        if row["request_json"] is not None
        else None
    )
    if kind == "export" and request is None:
        raise ValueError("export render is missing request_json")
    raw_segments = json.loads(row["segments_json"])
    if not isinstance(raw_segments, list):
        raise ValueError("segments_json must be a JSON array")
    segments = tuple(HighlightsSegment.model_validate(item) for item in raw_segments)
    progress = (
        Progress.model_validate_json(row["progress_json"])
        if row["progress_json"] is not None
        else None
    )
    error = (
        ApiError.model_validate_json(row["error_json"]) if row["error_json"] is not None else None
    )
    return StoredRenderRecord(
        render_id=render_id,
        job_id=job_id,
        kind=cast(Literal["export", "highlights"], kind),
        video_id=video_id,
        captions=bool(row["captions"]),
        request=request,
        segments=segments,
        order=cast(Order, order),
        state=cast(State, state),
        progress=progress,
        error=error,
        file=_parse_opt_path(row["file_path"], base_dir),
        duration_s=_parse_opt_finite_float(row["duration_s"], "duration_s", allow_zero=True),
        created_at=_parse_dt(row["created_at"]),
        started_at=_parse_opt_dt(row["started_at"]),
        updated_at=_parse_dt(row["updated_at"]),
        finished_at=_parse_opt_dt(row["finished_at"]),
        filename=_parse_opt_str(row["filename"], "filename"),
        layout_key=_marked_layout_key(row),
        effective_layout=_parse_opt_str(row["effective_layout"], "effective_layout"),
        layout_note=_parse_opt_str(row["layout_note"], "layout_note"),
        caption_style=_parse_caption_style(_optional_column(row, "caption_style")),
        caption_options=_parse_caption_options(_optional_column(row, "caption_options_json")),
        automatic=bool(_optional_column(row, "automatic")),
        framing=RenderFraming.from_json(_optional_column(row, "framing_json")),
        supersedes=_parse_opt_str(_optional_column(row, "supersedes"), "supersedes"),
        superseded_by=_parse_opt_str(_optional_column(row, "superseded_by"), "superseded_by"),
        copy_held=bool(_optional_column(row, "copy_held")),
        copy_pending=bool(_optional_column(row, "copy_pending")),
        copied_to=_parse_opt_path(_optional_column(row, "copied_to"), base_dir),
    )
