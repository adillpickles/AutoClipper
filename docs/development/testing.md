# Testing Strategy

| | |
|---|---|
| **Status** | Current test guidance. pytest is configured in `pyproject.toml` (`[tool.pytest]`). Coverage target below. |
| **Last updated** | 2026-12-08 |

## Goals

Tests protect the parts where bugs are **silent**: a label shifted by 10 seconds or a z-score computed with test data won't crash anything. It will quietly make results wrong. Test those parts hardest.

## Test types

| Type | What | Where | Network? | Runs in CI |
|---|---|---|---|---|
| **Unit** | Pure functions: parsing, moment merging, windowing, features, metrics | `tests/<module>/` | ❌ never | ✅ always |
| **Contract** | A stage's output matches [data model](../architecture/data-model.md) (columns, dtypes, keys) | `tests/<module>/` (schema checks) | ❌ | ✅ |
| **Integration** | Several stages chained on a tiny synthetic VOD (generated audio + fake chat + fake clips) | `tests/integration/` | ❌ | ✅ |
| **Live API** | Real Twitch API / tool calls | `tests/live/`, marked `@pytest.mark.live` and excluded by default | ✅ | ❌ (manual, needs `.env`) |
| **Web unit** | Components and the API client (Vitest, jsdom) | `web/src/**/*.test.ts(x)` | ❌ | ✅ (`web.yml`) |
| **Web end-to-end** | The demo path in a real browser (Playwright, Chromium) | `web/e2e/` | ❌ | ✅ (`e2e.yml`) |
| **Metric checks** | Eval metrics match hand-computed values on toy inputs | `tests/eval/` | ❌ | ✅ |

## Must-have tests (by area)

- **Duration parsing:** `"3h8m33s"`, `"45m"`, `"59s"`, `"1h0m0s"` → seconds.
- **Moment merging:** overlapping, gap-boundary, disjoint, long connected chains, null offsets, duplicate snapshot observations and deterministic ties under the adopted grouping rule.
- **Windowing:** exact boundaries, last partial window, muted-segment flags.
- **Labels:** window/moment overlap at edges (touching ≠ overlapping, unless the rule says so), confident-negative buffer.
- **Features:** empty chat window → raw counts/rates 0 not NaN (its z-score still follows the formula), zero-variance VOD → z-score 0, lead/lag at VOD edges.
- **Pseudonymization:** the same name + salt gives the same hash, a different salt gives a different hash, and the raw name never appears in output.
- **Splits:** no broadcaster appears in two splits. Deterministic given the seed.
- **Metrics:** hit rate@10, recall@k, NDCG, the ±15 s one-to-one matching and bootstrap on tiny hand-worked examples.
- **Export:** FFmpeg command construction (as data, without running FFmpeg in unit tests). One integration test on a generated 5-second clip ([FFmpeg tests](#ffmpeg-tests)).

## Fixtures

- Live in `tests/fixtures/`. **Synthetic only**: fake usernames (`user_001`), invented messages, generated audio (sine bursts, noise).
- Keep them tiny (KB). Generate larger ones on the fly in a fixture function.
- Recorded API responses (for client tests) use fake usernames and IDs so tests stay deterministic.
- **Synthetic dataset** (development data bigger than a fixture, see below). Generate it; never commit it.
- **Isolation from your machine:** an autouse fixture in `tests/conftest.py` runs every test with its own empty `tmp_path` as the working directory. It removes the environment variables behind AutoClipper's settings, clears the `get_settings()` cache before and after the test, and undoes `configure_logging()` afterwards. Tests therefore never read your `.env`, and the default data and artifacts dirs point into `tmp_path`. Set a value with `monkeypatch.setenv(...)` or by writing `tmp_path / ".env"`. Find fixture files relative to `__file__`, not the working directory. Explicitly selected `live` tests are the exception: they keep your working directory, `.env` and environment so they can use real credentials (the settings cache and logging are still reset).

### Synthetic dataset

`autoclipper synth` generates a small fake dataset for feature, evaluation, app and export work before real data exists (`autoclipper.synthetic`, #15):

```bash
uv run autoclipper synth --seed 1                  # writes data/synthetic/seed-1/
uv run autoclipper synth --out <dir> --seed 1      # or any new or empty directory
uv run autoclipper synth --seed 1 --no-video       # without FFmpeg (tables and WAVs only)
uv run autoclipper synth --pilot --seed 1 --no-video  # six VODs, five fake streamers
uv run autoclipper build-dataset --data-dir data/synthetic/pilot-seed-1 --dataset-version smoke-v1 --seed 42
```

- **Contents:** 3 fake VODs of 3–5 minutes from 2 fake broadcasters (`user_001`, `user_002`; IDs like `9000000001`). Viewer clips that overlap, touch end to start, nearly touch (3 s gap) and stand alone; one clip with a null `vod_offset_s` and one with a null `video_id`; one VOD without clips. Chat with a burst 3–8 s after every planted highlight, a quiet stretch per VOD, native and third-party emotes, and one message linking a clip. A 16 kHz mono WAV per VOD, loud at each highlight and digitally silent in the one muted segment (listed in that VOD's `muted_segments`). A `testsrc2` test-pattern MP4 per VOD carrying the same audio, as long as the VOD by default (`--video-duration` changes it).
- **Layout** mirrors the data dir: `processed/{broadcasters,vods}.parquet`, `processed/clips/synthetic-seed-<seed>.parquet`, `interim/chat/<video_id>.parquet`, `interim/audio/<video_id>.wav`, `raw/video/<video_id>.mp4`, `catalog.parquet` and `manifest.json`.
- **Schemas** follow the tables in [data model](../architecture/data-model.md). Chatters and clip creators appear only as `*_hash` values, computed with `autoclipper.privacy.pseudonymize` and a public synthetic salt (not `AUTOCLIPPER_CHAT_HASH_SALT`).
- **Pilot profile:** `--pilot` adds three fake streamers, each with one generated VOD following the first VOD's event pattern, for six VODs across five streamers. Its default directory is `data/synthetic/pilot-seed-<seed>/`; the usual scenario and directory stay the same. Use this profile for the exact 3/1/1 streamer-fold dataset build; the two-streamer profile is deliberately refused by `build-dataset`.
- **Manifest:** seed, generator version, profile (`standard` or `pilot`), library versions, every file's SHA-256, and the planted highlights (`planted_events`: highlight time, audio and chat burst windows, clip IDs), quiet stretches and muted segments, so tests can check signals against where they were planted. Generator version 3 adds the pilot profile.
- **Determinism:** the same seed and generator version give byte-identical Parquet files, WAVs and manifest with the locked dependencies (Parquet embeds the pyarrow version, so other library versions give other bytes). Videos were byte-identical across runs with one FFmpeg build, but that is not guaranteed. Different seeds jitter positions, durations, text and IDs; the edge cases stay the same.
- **Safety:** the command refuses a directory that isn't empty. `--force` replaces only an earlier synthetic dataset, and only if its directory holds nothing but the files its `manifest.json` lists; any other file makes it refuse. The earlier dataset is deleted only after the new one is in place, and is put back if the swap fails (e.g. one of its files is open on Windows). A failed run leaves nothing behind.
- **In tests:** call `generate_dataset(tmp_path / "synthetic", seed=...)` from `autoclipper.synthetic` (well under a second without video).

**Keep generated output separate from the working directory.** The isolation
fixture makes `tmp_path` the current directory. The synthetic generator publishes
by replacing its output directory, so use a child such as `tmp_path / "data"`,
never `tmp_path` itself. Windows rejects removing the current directory with
`[WinError 32]`; POSIX may remove it and leave the process in an unlinked directory.
The verifier tests guard this operation on every platform, so the same setup
mistake fails locally before a Windows CI run. This is a deterministic setup
error; retries or platform skips would hide it. See the
[dataset audit](../data/dataset-v1-audit.md#windows-ci-failure-on-pr-284).

Record which platforms actually passed. Before reporting a published PR's CI as
verified, inspect every job on its latest head commit; a local pass and pending
Windows check do not establish a passing matrix. Older commits keep their
historical results even after a new commit fixes the failure.

## Conventions

- pytest, with plain `assert`s. Use `pytest.approx` for floats.
- File naming: `tests/<module>/test_<file>.py`. Test names describe behavior: `test_merge_clips_joins_clips_within_gap`.
- One behavior per test. Use parametrize for edge-case tables.
- No sleeps, no network, no reliance on wall-clock time in unit tests. Inject clocks and HTTP clients. An autouse fixture in `tests/conftest.py` makes every internet address unknown outside `live` tests, so a forgotten stand-in can't reach a real service.
- Test **behavior, not implementation**. A refactor that keeps behavior shouldn't break tests.
- Bug fixes come with a regression test that fails before the fix.
- Live tests are deselected by default: a hook in `tests/conftest.py` adds `and not live` to every `-m` expression that doesn't name `live` (a marker alone doesn't exclude anything, and an `addopts` default would be replaced by any `-m` on the command line). So `-m "not slow"` still skips them; only an expression that names `live`, such as `-m live`, can select them. `tests/test_pytest_config.py` checks this. Explicit live runs need configured credentials and tools and never run in ordinary CI.
- **Testing pytest itself** (`pytester`): run the throwaway session with `runpytest_subprocess`, never `inline_run` or the in-process `runpytest`. An in-process session shares the outer run's garbage collector, warning filters and unraisable-exception hook, so an unclosed file left behind by an unrelated earlier test can be collected during it and fail it under `filterwarnings = ["error"]`. That fails only in full-suite runs (#225). `_run_pytest` in `tests/test_pytest_config.py` also turns the cache provider off, sets a timeout, keeps `PYTEST_ADDOPTS` and `CI` out of the child, and reads outcomes from a JUnit report.

## Configuration

Set in `[tool.pytest]` in `pyproject.toml` (pytest 9 native TOML config):

- `testpaths = ["tests"]`, so a bare `uv run pytest` runs the whole suite.
- `tmp_path_retention_policy = "failed"` removes passing tests' `tmp_path` directories at teardown
  and keeps the files from failed test bodies for debugging. Shared directories from
  `tmp_path_factory` can remain after a failed session. `tmp_path_retention_count = "2"` sets a
  two-session retention window under `%TEMP%\pytest-of-<user>` on Windows or
  `$TMPDIR/pytest-of-<user>` on Unix-like systems (`/tmp/pytest-of-<user>` if `TMPDIR` is unset
  and `/tmp` is available).
- `--import-mode=importlib`: test folders need no `__init__.py`, and files in different folders may share a name (`tests/ingest/test_chat.py`, `tests/features/test_chat.py`).
- `strict = true`: an unregistered marker is an error, so a typo like `@pytest.mark.lvie` can't slip a live test into CI. Register new markers under `markers`. `xfail` is strict too: an unexpected pass fails.
- `filterwarnings = ["error"]`: warnings fail the test. If a third-party library warns and you can't fix the cause, add a targeted `ignore:` entry with a comment saying why.
- `-n auto` ([pytest-xdist](https://pytest-xdist.readthedocs.io/)): the suite runs in parallel. `auto` means half the CPUs but at least 4, and never more than the CPU count (`pytest_xdist_auto_num_workers` in `tests/conftest.py`): 8 on a 16-thread laptop, 4 on GitHub's runners. One worker per CPU starved the tests that give a child process about a second to start. `-n 0` runs the suite in one process (handy with `pdb`, or to read output in order); `-n 4` picks a count, as does the `PYTEST_XDIST_AUTO_NUM_WORKERS` environment variable for `auto`. Use `-n 0` for a quick single-test run too, since starting every worker costs a second or two. Don't use `-p no:xdist`: `addopts` still passes `-n`, so pytest rejects the command.
- No reruns: a failing test fails at once. A `[WinError 5] Access is denied` or `[WinError 32]` failure on Windows means some rename doesn't go through `autoclipper.fsutil` yet (`replace_with_retry` or `retry_windows_lock`, conventions § 5); fix that call site rather than retrying the test. `-ra` lists every test that didn't pass in the summary.

### Parallel-safe tests

Each worker is a separate process collecting the whole suite, so:

- **Parametrize IDs must be the same in every process.** Values that differ between runs (timestamps inside generated archives, random data, object reprs) need explicit `ids=`, or the workers refuse to start with "Different tests were collected".
- **Write only under `tmp_path`** (or `tmp_path_factory` for module and session fixtures). Each worker gets its own base temp directory; a fixed path outside it would be shared between workers.
- **Ports:** bind to port `0` and read the one the OS picked, as the local HTTP servers in `tests/ingest/test_media.py` and `tests/models/test_title_polish.py` do.
- **Environment and working directory:** change them only with `monkeypatch`, which the isolation fixture already does per test. Each worker has its own process environment.
- **Module and session fixtures** run once per worker that needs them, not once per run. Keep them cheap or deterministic; never rely on one running first.
- **pytester sessions** (`tests/test_pytest_config.py`) run without the outer worker's `PYTEST_XDIST_*` variables. They use `-n 0` by default, and the temp retention check also runs with two workers.

Windows launcher and packaging tests (`tests/scripts/test_package_windows.py`) run the real C# launcher and the compiled stub browsers off-screen and without taking focus: `_launcher_env` sets `AUTOCLIPPER_LAUNCHER_QUIET=1`, which makes the launcher's windows open off-screen with no taskbar button and skips its focus calls. Never set that variable outside tests. Each C# program is compiled once per test process (`_compile` caches `csc` output by arguments and input files).

## FFmpeg tests

FFmpeg is a system binary ([tooling](../decisions/0002-language-and-tooling.md)), and every call to it goes through `autoclipper.ffmpeg`. Tests come in two kinds:

- **Unit tests** need no FFmpeg. Check the argument list that `ffmpeg_command` / `ffprobe_command` builds, or pass a fake `runner` to `run_command`, `probe` or `ffmpeg_version` that records the commands and returns canned `CommandResult`s (`RecordingRunner` in `tests/test_ffmpeg.py` is an example).
- **FFmpeg tests** run the real `ffmpeg`/`ffprobe`. Mark them `@pytest.mark.ffmpeg`; tests that use the `make_test_media` fixture get the marker automatically.

When `ffmpeg` or `ffprobe` is not on `PATH`, `tests/conftest.py` decides what happens to FFmpeg tests:

| Where | `CI` environment variable | FFmpeg tests |
|---|---|---|
| Locally | unset, or anything other than `true`/`1` | **Skipped**, with the reason in the `-ra` summary |
| CI | `true` or `1`, case-insensitive (GitHub Actions sets `CI=true`) | **Error**, so CI can't go green by skipping them |

CI installs FFmpeg on Ubuntu and Windows (`.github/workflows/ci.yml`) and prints its version. Locally, `CI=true uv run pytest` gives the CI behavior, and `uv run pytest -m "not ffmpeg"` leaves FFmpeg tests out (the hook in `tests/conftest.py` still adds `and not live` to any `-m` expression that doesn't name `live`).

`make_test_media` returns a function that generates a small file in the test's `tmp_path` from FFmpeg's `testsrc2` test pattern (H.264) and a constant `sine` tone. Annotate the fixture as `Callable[..., Path]`:

```python
def test_probe_reads_a_tone(make_test_media: Callable[..., Path]) -> None:
    video = make_test_media()  # test.mp4: 1 s, 320x180 at 25 fps, 48 kHz stereo AAC
    tone = make_test_media(
        "tone.wav", duration_s=5.0, video_size=None, sample_rate_hz=16_000, channels=1
    )
```

Keyword arguments: `duration_s`, `video_size` (`(width, height)`, or `None` for audio only), `frame_rate`, `sample_rate_hz`, `channels`, `tone_hz`. The file extension picks the container and its default audio codec. Generated media exists only in `tmp_path`; never commit it.

## End-to-end tests (web)

Playwright specs in `web/e2e/` walk the demo path in headless Chromium: start page → a VOD link (a new ID each run, so a finished analysis from another test or run is never reused) → setup page → "Find moments" → library → results (the progress while the analysis runs, then one clip tile per moment found) → the clip pop-up (`?clip=` and the arrow keys) → highlights dialog → clip editor → back to the start page, where the form must work again without a reload (regression for #184) and the same VOD opens its finished results. Another test goes back from the setup page and the library and checks both pages still work, and one checks the setup page's range keys, layout picker and phone bottom bar at 375px. The library spec checks that the page loads (the empty state in browser mock mode), then that a submitted VOD gets a tile whose Details show its VOD ID, the sidebar's Library link, the All and By channel views, narrowing to a channel, and a status filter in the URL. The channels spec tracks a channel (after a failed lookup), queues two of its VODs from select mode, checks the "All" row, then untracks the channel and goes Back to its page, which must offer the field filled in without tracking it again. The shell spec checks that the sidebar starts collapsed, remembers being expanded across a reload and works from the keyboard, and that below 768px it opens as a drawer from the top bar. The settings spec creates a profile, changes its options, checks it survives a reload (also when the reload comes right after an edit, which is saved as the page unloads) and shows up as a start-page preset, then deletes it (it never touches the built-ins or the default, which the other specs use); a phone test checks the editor opens under the selected profile, that the selected row lands below the top bar, and that the page is no wider than the screen.

- **No backend by default.** `web/playwright.config.ts` builds the app and starts it on port 3197 (`E2E_PORT` changes it) in in-browser mock mode, so a run needs only Node and Chromium. A mock job takes about 20 seconds (`MOCK_STEP_MS`), and the whole suite about 35 seconds plus the build.
- **Against the backend.** With `E2E_API_ORIGIN=http://127.0.0.1:8000`, the app is built with `NEXT_PUBLIC_API_ORIGIN` set to it, and Playwright also starts `uv run autoclipper serve --jobs mock` from the repo root (it needs `uv sync` and FFmpeg for the sample videos, and allows the test origin through `AUTOCLIPPER_CORS_ORIGINS`). The specs are the same.
- **Mock counts, not demo counts.** Mock results have 3 moments, the real demo VOD gives 10. The specs read "Top N" in the results toolbar and expect N tiles, so they hold for either.
- **Selectors** go by role and accessible name and live in `web/e2e/selectors/`, one module per page (`web/e2e/selectors.ts` re-exports them); multi-step flows the specs share (paste a link, continue, find moments) live in `web/e2e/flows.ts`. When a screen's copy or structure changes, update the page's module in `web/e2e/selectors/` (or `flows.ts` for a shared flow) rather than the specs. Prefer adding a proper accessible name in the app over a CSS selector.
- **Sample mode** (#347) has its own config, `web/playwright.sample.config.ts`, and specs in `web/e2e/sample/`: the guided tour on desktop and at 375 px, the "do this in the app" note for what needs a server, and no console errors or requests to other origins. It builds the app with `NEXT_PUBLIC_API_MODE=sample` over a synthetic sample set (`web/scripts/make-test-sample.mjs`: two made-up streams and FFmpeg test patterns in `web/public/sample-test/`, served with `NEXT_PUBLIC_SAMPLE_BASE=/sample-test`), so it needs FFmpeg but no real clips. It serves on port 3820 (`E2E_SAMPLE_PORT`).
- **Outside CI** a server already running on the port is reused as is, so stop a stale one (or change `E2E_PORT`) after changing app code or the API mode.
- **CI** (`.github/workflows/e2e.yml`) runs all three variants (browser mock, backend mock, sample mode) on PRs touching `web/` or the backend API, caches the Chromium download per Playwright version and uploads `playwright-report/` and `test-results/` (traces, screenshots) when a test fails. Open a trace with `npx playwright show-trace <trace.zip>`.

```bash
cd web
npx playwright install chromium   # once per Playwright version
npm run test:e2e                  # browser mock mode
E2E_API_ORIGIN=http://127.0.0.1:8000 npm run test:e2e   # against autoclipper serve --jobs mock
npm run test:e2e:sample           # sample mode and its tour, over the synthetic sample set (FFmpeg)
npx playwright show-report        # the last run's HTML report
```

## Commands

```bash
uv run pytest                       # unit + contract + integration, in parallel; live tests are deselected
uv run pytest -n 0                  # the same, in one process
uv run pytest tests/test_cli.py     # one file (or a folder, or file::test_name)
uv run pytest -m live               # real services; configured credentials required
uv run pytest -m "not live and not ffmpeg"   # also leave out tests that run the real FFmpeg
uv run pytest --cov=autoclipper     # with a coverage report (branch coverage, missing lines)
```

Coverage target: ≥ 80% for `labels/`, `features/` and `eval/`. No hard target elsewhere. Meaningful tests beat a coverage number.
