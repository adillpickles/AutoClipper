# AGENTS.md

The operating manual for **anyone changing this repository**: AI coding agents (Claude Code, Codex, Cursor, Copilot, …) and humans. Agents: read it before starting a task. Details live in `docs/`; this file tells you which doc to read for which task.

> If this file and another doc disagree, **this file wins** and the other doc has a bug. Fix it in your PR.

---

## 1. What we're building (30-second version)

AutoClipper finds the best moments in a long **Twitch VOD** and turns them into ready-to-post vertical clips. The user gives the app a VOD (a link, or a VOD they already downloaded). The app pulls the stream's chat and audio, finds the moments that were funniest or most hype, and comes back with the **best clips (5 to 20, by stream length) already cut to 9:16, captioned and ranked**, each with a one-line reason. The user can preview a clip, nudge its start/end and download it, or join the top moments into one 16:9 **highlights video** to watch.

Three users, one app: **clippers** and **small streamers** want the vertical clips to post; **viewers** who missed a stream want the highlights video.

How it finds moments: chat explodes and the streamer gets loud right after something happens. We measure those signals for every few seconds of the VOD, use the clips viewers already made as examples of "good moments", and train a model (logistic regression, then LightGBM) to score every moment. Simple rules (biggest chat spike, loudest moment) are the baselines the model has to beat.

**Context:** AutoClipper is a student data-science project for the CUNY Tech Prep (CTP) fellowship. The initial setup uses `autoclipper serve` plus the web app in a browser. Collection and storage can be shared, and hosted deployment is an option when useful. A project website and downloadable app are planned distribution options (stretch). See [data sources and delivery defaults](docs/decisions/0011-data-sources-and-local-delivery.md).

Full scope (must / should / could / won't): [`docs/product/prd.md`](docs/product/prd.md#scope-at-a-glance). Plan and dates: [`docs/product/roadmap.md`](docs/product/roadmap.md).

## 2. Current state

- [`docs/project/status.md`](docs/project/status.md) is the source of truth for what exists. Read it first.
- **Built:** Python tooling and CI, config/logging, a shared FFmpeg runner, the `autoclipper synth` fake-data generator, the Twitch API client, viewer-clip fetching, the chat replay parser, the `autoclipper ingest` command (metadata, clip snapshot, chat and audio for one VOD, with a catalog), VOD audio download with 16 kHz mono normalization, vertical-MP4 export (cut, reframe and burned-in captions; `autoclipper export` and real export rendering in the backend), the 16:9 highlights video renderer (`autoclipper highlights`, joining an analysis result's moments with fades, optional captions), VOD time windows and viewer-clip moments, chat, reaction and audio features per window, the step-1 evaluation (`autoclipper evaluate`), candidate generation in the `AnalysisResult` format, the four baselines, the `autoclipper train` command (logistic regression and LightGBM scorers), the `autoclipper analyze` command (ingest → windows → features → scoring → ranked candidates, with the API contract's warnings and failure codes), and the backend API (`autoclipper serve`), whose jobs run the real analysis pipeline by default while the built-in mock scenarios stay available for frontend work. The Next.js app has the start, setup, channels, library, settings, results (with a running analysis's progress and a scrubbable timeline), clip editor and highlights screens, connected to the backend via `NEXT_PUBLIC_API_ORIGIN` with in-browser mock mode still available, and a read-only **sample mode** (`NEXT_PUBLIC_API_MODE=sample`) that serves two real finished analyses with a guided tour for the public demo (`scripts/export_sample.py` makes the set; [deploy](docs/development/deploy.md)). `scripts/demo.sh` / `scripts/demo.ps1` set it all up with one command, and `site/` is the static landing page.
- **Run on real data:** the pilot collection ingested 25 real VODs (#35). The whole demo path (analysis, backend jobs and exports) has run end to end on the real VOD 2941757172.
- **Validation on real data:** [exp-004](experiments/exp-004-baselines/README.md) records the four baselines on the frozen dataset v1 validation streamer (#41), [exp-005](experiments/exp-005-logreg/README.md) logistic regression (#42; `scripts/evaluate_models.py`) and [exp-006](experiments/exp-006-lightgbm/README.md) LightGBM with a 30-trial search (#43; `scripts/tune_model.py`) next to them. On all four non-test streamers ([exp-007](experiments/exp-007-all-streamers/README.md), #346; `scripts/evaluate_rotation.py`), untuned LightGBM and logistic regression beat the shipped chat + loudness + ranking rules on top-clip recall@10 by the rule fixed before the run, both close to the line. [exp-008](experiments/exp-008-lightgbm-5-seed/README.md) (#47) measured untuned LightGBM averaged over 5 seeds on the same 20 validation VODs: 44.6% against the rules' 25.8%, better on all four streamers, with the ranking rules off. The one-time test on the reserved streamer ([exp-009](experiments/exp-009-held-out-test/README.md), #49) did not repeat that: there the rules found more of the biggest clips, so that model was not proven better than the rules on streamers it hadn't seen. [exp-012](experiments/exp-012-better-ranking/README.md) (#371; `scripts/evaluate_better_ranking.py`) trained a ranker on 36 streamers and scored it once on 10 sealed ones: 34.2% against the rules' 25.3% (95% interval of the gain −4.0 to +21.7, better on 6, worse on 3), which beats them by the rule fixed before the run; `lightgbm-v1` didn't. Counting viewers' clips in the score added 6.8 points (+3.0 to +10.6). The opt-in Whisper speech features (#64) made no clear difference to the model's top 10 on the validation VODs ([exp-010](experiments/exp-010-speech-features/README.md); `scripts/evaluate_speech.py`), so they don't change the ranking. Both dataset acceptance checks are recorded in team storage (#40).
- **The app's scorer:** the app ranks with exp-012's ranker (`view-ranker-v1`, downloaded once from a GitHub release, checksum-verified and cached; `scripts/build_app_model.py` builds it) and falls back to the `chat_loudness` baseline plus the ranking rules (#192) when it can't be used. On top of either, moments viewers clipped score higher ([viewer clips](docs/ml/modeling-plan.md#viewer-clips-in-the-score)). `AUTOCLIPPER_SCORER=chat_loudness` switches it off ([setup](docs/development/setup.md#the-apps-scorer)).
- **Not measured yet:** the blind taste test with real people (#69).
- **Work items** are GitHub issues. Pick any open issue whose **Depends on** items are merged.
- **Decided:** everything needed to build the MVP. Stack and layout are in [`docs/decisions/`](docs/decisions/README.md); data sources, pilot channels, chat handling, the model target and delivery are in [data sources and delivery defaults](docs/decisions/0011-data-sources-and-local-delivery.md); the backend/frontend API, including the highlights video, is in [`docs/architecture/api-contract.md`](docs/architecture/api-contract.md). There is no list of open questions: when something isn't specified, make the engineering call (§ 10).

## 3. What to read for which task

Always read: this file → `docs/project/status.md` → the issue. Then, by task type:

| Task touches… | Also read |
|---|---|
| Twitch API, VOD/chat download | `docs/data/data-sources.md` |
| Datasets, schemas, storage layout | `docs/architecture/data-model.md`, `docs/data/collection-plan.md` |
| Labels, windows, chat lag | `docs/data/labeling.md` |
| Features, models, training | `docs/ml/modeling-plan.md`, `docs/ml/features.md` |
| Metrics, experiments, results | `docs/ml/evaluation.md`, `docs/ml/experiments.md` |
| Cutting, cropping, captioning, highlights video | `docs/architecture/overview.md` § Export, `docs/architecture/api-contract.md` |
| Backend API or web UI | `docs/architecture/api-contract.md`, `docs/architecture/overview.md`, `docs/product/prd.md` § 4 |
| Repo layout, tooling, style | `docs/development/conventions.md` |
| Tests | `docs/development/testing.md` |
| Git, PRs, commits | `CONTRIBUTING.md`, `docs/development/git-workflow.md` |
| Writing issues | `docs/agents/writing-tasks.md` |
| Unfamiliar term | `docs/project/glossary.md` |

## 4. Repository map

```text
.
├── AGENTS.md              ← you are here
├── CLAUDE.md              ← Claude Code entry point; imports this file
├── README.md              ← public overview
├── CONTRIBUTING.md        ← "start here" reading order; issue → branch → PR → merge
├── pyproject.toml, uv.lock
├── configs/               ← channels.yaml and other non-secret config
├── src/autoclipper/       ← the Python package; cli.py is the `autoclipper` CLI
├── scripts/               ← one-command demo setup (demo.sh, demo.ps1), pilot and experiment scripts, profiling
├── site/                  ← static landing page (GitHub Pages)
├── tests/                 ← pytest suite
├── experiments/           ← experiment configs, summaries and write-ups (docs/ml/experiments.md)
├── notebooks/             ← exploration notebooks, outputs cleared (conventions § 8)
├── web/                   ← Next.js frontend
├── docs/                  ← product, architecture, data, ml, development, agents, decisions, project
└── .github/               ← issue/PR templates, CI
```

Also planned: git-ignored `data/` and `artifacts/`. Create a directory when a task needs it.

## 5. Commands

Run from the repo root. First-time setup is in [setup](docs/development/setup.md).

```bash
uv sync --extra captions       # create .venv with Python 3.12, locked deps and captions (`uv sync` skips captions)
uv run pre-commit install      # once per clone
uv run ruff check .            # lint (add --fix to apply safe fixes)
uv run ruff format --check .   # format check (uv run ruff format . reformats)
uv run pyright                 # type check
uv run pytest                  # tests, in parallel (-n 0 for one process); live tests are deselected (-m live runs only those)
uv run autoclipper --help      # CLI entry point
uv run autoclipper synth --seed 1   # fake dev dataset in data/synthetic/seed-1
uv run autoclipper synth --pilot --seed 1 --no-video  # five fake streamers for dataset builds
uv run autoclipper build-dataset --data-dir data/synthetic/pilot-seed-1 --dataset-version smoke-v1 --seed 42
uv run autoclipper train --config configs/train-synthetic.yaml  # train logreg/LightGBM into artifacts/models/
uv run autoclipper analyze <vod link> [--video FILE] [--scorer NAME | --model artifacts/models/<run_id>]  # ranked moments as artifacts/analysis/<video_id>.json
uv run autoclipper evaluate --help  # hit rate@10 report for a scorer's candidates
uv run autoclipper ingest <vod link>  # metadata, clips, chat and audio for one VOD into data/
uv run autoclipper export <video> --start 10 --end 40   # vertical clip in artifacts/exports/
uv run autoclipper highlights <result.json> --video <path>   # 16:9 highlights video in artifacts/highlights/
uv run autoclipper serve             # backend API on http://127.0.0.1:8000 (real analysis jobs; --jobs mock for the built-in scenarios)
```

CI runs `uv sync --locked`, Ruff, Pyright and pytest on Ubuntu and Windows. Add dependencies with `uv add <pkg>` (dev tools: `uv add --dev <pkg>`) and commit `pyproject.toml` and `uv.lock` together. Use `uv run …` for everything.

## 6. Engineering basics

1. **Nothing heavy or secret in git.** No video/audio files, VOD or chat dumps, model weights, `.env`, tokens or keys. `data/` and `artifacts/` are git-ignored. Small synthetic test fixtures under `tests/fixtures/` are fine.
2. **Every change goes through a PR** from a branch (`main` is protected). Keep `main` green.
3. **Don't invent results.** Metrics and performance claims come from a reproducible run in `experiments/`. Write "TBD" otherwise.
4. **Keep docs true.** If you change behavior, a schema, a label definition or a metric, update the doc that describes it in the same PR.

## 7. How to do a task

1. **Read** this file, `status.md`, the issue, the docs from §3 and the code you'll touch.
2. **Decide and build.** Make sensible decisions yourself and note them in the PR description. For a large change, write a short plan first (in the PR or the issue) and then go.
3. **Branch:** `<type>/<issue#>-<short-slug>`, e.g. `feat/24-audio-features`.
4. **Implement and test.** Follow [conventions](docs/development/conventions.md). Test the changed behavior; bug fixes get a regression test.
5. **Update docs** in the same change, including `docs/project/status.md` when project state changes.
6. **Check your work:** run the checks relevant to the change and read your full diff. Say in the PR what you ran and anything that couldn't run.
7. **Commit** with short [Conventional Commits](https://www.conventionalcommits.org/) messages, e.g. `feat(features): add chat message rate`.
8. **Publish when requested.** Implement, test and commit autonomously. Push branches or open/update PRs when the user requests publication; a request to update an existing PR includes pushing the needed commits. Use [the template](.github/pull_request_template.md): what changed, the decisions you made, how you verified it, what's uncertain. Your human handles merging.

For substantial changes, an optional second opinion can help. See the [review guide](docs/agents/reviewing-agent-prs.md) for project-specific checks.

## 8. Definition of done

- [ ] The issue's "Done when" list is met (or the PR says why not).
- [ ] Relevant checks pass, or the PR states what remains unverified.
- [ ] New logic has tests.
- [ ] Docs affected by the change are updated.
- [ ] No media, data or secrets in the diff.
- [ ] UI changes include a screenshot when available.

## 9. Conventions at a glance

Full detail in `docs/development/conventions.md`.

- **Python:** 3.12, type hints everywhere, Ruff formatting (line length 100), `snake_case` modules and functions, `PascalCase` classes.
- **Time:** offsets inside the pipeline are **float seconds from VOD start** (`*_s` suffix). Wall-clock timestamps are **UTC, ISO-8601**. Never mix the two.
- **IDs:** Twitch's string IDs as-is (`video_id`, `clip_id`, `broadcaster_id`). Don't cast them to int.
- **Config:** environment variables (see `.env.example`) loaded through `autoclipper.config`. No hard-coded paths, keys or streamer names in library code.
- **Paths:** `pathlib.Path`. Code runs on Windows, macOS and Linux.
- **Logging:** the `logging` module in library code; the CLI may print.
- **Determinism:** training and eval entry points take a `seed`. Splits are saved to disk.
- **Data:** tabular data is Parquet, queried with DuckDB or Polars/pandas. Schemas: `docs/architecture/data-model.md`.

## 10. When you're unsure

- **Build from the documented defaults.** They make the first implementation concrete and can evolve with the product. Shared collection, shared storage and hosted deployment are valid options; choose the arrangement that fits the task and resources. Update affected contracts in the same change.
- **Ambiguous requirement:** pick the option that best serves the product in §1, note the assumption in the PR, and keep going.
- **Technical choice the docs don't cover** (a library, a threshold, a file layout, model parameters): make the call yourself, explain it in the PR, and update the doc if it changes a documented contract. Don't stop to ask, and don't open "needs a decision" issues.
- **Doc is wrong or stale:** fix it in your PR.
- **Found an unrelated bug:** open a `bug` issue (or fix it in a separate PR).

## 11. Notes for specific agents

- **Claude Code** reads `CLAUDE.md`, which imports this file.
- **Codex, Cursor, Copilot and others** read this file directly.
- **Parallel agents:** separate git worktrees and separate issues; don't edit the same files at once. See `docs/agents/parallel-work.md`.
- **Windows hosts:** `.gitattributes` enforces LF except `.bat`, `.cmd` and `.ps1` (CRLF). Use forward slashes in docs and code paths.
- **No AI attribution.** Don't add co-author, contributor or "generated by" lines to commits, PRs or files, and don't list an AI agent as an author or owner. The human who opens the PR is the author.
