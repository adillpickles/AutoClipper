# exp-011: do people rate the app's clips higher than the chat-spike baseline's?

- **Issue** [#69](https://github.com/adillpickles/AutoClipper/issues/69)
- **Question** Shown one clip at a time without knowing which method picked it, do people rate
  the clips of the app's scorer higher (1 to 5) than those of the chat-spike baseline?
- **Primary metric + success criterion (set in advance)** The paired difference: per rater, the
  mean rating of our clips minus the mean rating of the baseline's, averaged over raters. Ours is
  **rated higher** when at least 10 raters rated both methods' clips and its 95% two-way
  bootstrap interval (raters and clips resampled) is above 0; **baseline rated higher** when it
  is below 0; else **no clear difference** ([config.yaml](config.yaml)).
- **Status** Kit built; not rated yet. Every number below is TBD until real raters answer.
- **VODs** TBD (IDs, streamers, how they were chosen)
- **Raters** TBD (how many, how recruited; e.g. classmates or Demo Night visitors)
- **Git SHA** TBD (build: `key.json`'s `git_sha`; analysis: `summary.json`'s `git_sha`)
- **Seeds** Build TBD; bootstrap 0
- **Commands**

  ```bash
  # 1. Analyze each VOD with both methods.
  uv run autoclipper analyze <vod link> --video <vod.mp4> --out artifacts/analysis/<id>-ours.json
  uv run autoclipper analyze <vod link> --video <vod.mp4> --scorer chat_spike \
      --out artifacts/analysis/<id>-chat_spike.json
  # 2. Build: repeat --ours/--baseline/--video once per VOD. Writes artifacts/taste-tests/<test_id>/.
  uv run python scripts/taste_test_build.py --test-id <test_id> --seed <seed> \
      --ours artifacts/analysis/<id>-ours.json --baseline artifacts/analysis/<id>-chat_spike.json \
      --video <vod.mp4>
  # 3. Send raters the zipped page/ folder (never key.json); collect the files it downloads
  #    into artifacts/taste-tests/<test_id>/answers/.
  # 4. Analyze.
  uv run python scripts/taste_test_analyze.py --key artifacts/taste-tests/<test_id>/key.json \
      --answers artifacts/taste-tests/<test_id>/answers --out experiments/exp-011-taste-test
  ```

## How the test works

**Clips.** From each VOD's top 10 per method, moments both methods picked (temporal IoU ≥ 0.5)
are left out of both, and so are clips a simple word-list check flags as profane (spoken words
from the transcript cache; chat when at least 3 messages and 25% of the clip's messages
swear). Clips with neither transcript nor chat are watched by hand before sending, and any
unsuitable one is left out with `--skip VIDEO_ID:SECONDS`. The rest are taken rank by rank, the
same number from both methods in every VOD, until each method has 10. They are rendered like
`autoclipper export` (`center_crop`, no captions), shuffled with the build seed and named
`clip-01` to `clip-20`; the page shows nothing else about them.

**Raters.** Each rater opens `index.html` from the page folder in a browser (no install, no
server, nothing sent anywhere). The page gives them a random rater code and its own shuffled
order of the clips, and they rate each clip from 1 (wouldn't watch) to 5 (would post it), with
an optional comment. *Download answers* saves a JSON (or CSV) file to send back. No names are
asked for.

**Analysis.** Mean rating per method and the paired difference, each with a 95% percentile
interval from 2,000 bootstrap resamples that draw raters and, within each method, clips with
replacement, so the interval covers both who rated and which clips were picked. A resample whose
statistic has no usable ratings is skipped; the report says how many were skipped and leaves the
interval as unavailable when more than half were skipped. Also reported:
how many raters rated each method higher, ratings given without playing the clip, and the mean
rating in the first and second half of each rater's order. `ratings.csv` holds every rating
(raters as `rater_1`, `rater_2`...) so the numbers below can be recomputed; comments stay in the
git-ignored artifacts.

## Results

TBD: paste `summary.md` here once at least 10 raters have answered.

| Method | Scorer | Clips | Ratings | Mean rating (95% CI) |
|---|---|---|---|---|
| ours | TBD | TBD | TBD | TBD |
| baseline | chat_spike | TBD | TBD | TBD |

Paired difference (ours - baseline, per rater): TBD (95% CI TBD).

## Conclusion

TBD.

## Notes and caveats

- About 10 raters and 20 clips is a small sample; the two-way bootstrap is honest about that, so
  expect a wide interval.
- Classmates are not the target audience (clippers, small streamers, viewers); say who rated.
- Leaving out shared moments and profane clips changes which clips are rated: the result is
  about the moments where the two methods differ, among clips fit to show a class.
- Clips are rated one at a time, not side by side. The paired A/B design in
  [evaluation § 7](../../docs/ml/evaluation.md#7-blind-taste-test) (`scripts/taste_test.py`) is
  the other way to run this; the two answer different questions and can run together.
