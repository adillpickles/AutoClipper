# Roadmap

| | |
|---|---|
| **Status** | The MVP is built and Demo Night has passed. The weekly plan below is kept as a record. |
| **Last updated** | 2026-12-22 |

**Key dates (2026):**

| Date | What |
|---|---|
| **Wed Dec 2** | Feature freeze |
| **Thu Dec 3, 6:30 pm** | Homework and demo prep due |
| **Fri Dec 4** | Demo of Demos |
| **Fri Dec 11** | Dress rehearsal |
| **Mon Dec 14** | Demo Night |

Tasks are GitHub issues. Each issue lists what it depends on; anything whose dependencies are merged can be picked up.

## Where we are (2026-12-22)

**Done:** the MVP works end to end on real Twitch VODs, in a browser from source or as a Windows app. What exists today is in [project status](../project/status.md). In short:

- **Data and models:** 25 pilot VODs (#35), dataset v1 (#40), the baselines (#41) and both models (#42, #43). The app ranks with a model trained on 36 streamers and falls back to chat plus loudness and the ranking rules (#47, #192). On 10 streamers it had never seen, the model found more of the biggest clips than those rules, on a small test ([exp-012](../../experiments/exp-012-better-ranking/README.md)).
- **App:** ranked vertical clips, clip editor, highlights video, timeline, library, channels and a "How it works" page (#354). YouTube links work too (#376).
- **Demo:** results write-up (#49) and demo prep (#50).

**Left:** the blind taste test with real people (#69).

## The plan in one picture

```mermaid
flowchart LR
    D[Get data: pilot VOD links, TwitchDownloader chat + audio, viewer clips] --> F[Signals: chat + audio numbers per few seconds]
    F --> B[Baselines: chat spike, loudness]
    F --> M[Model: logistic regression, then LightGBM]
    B --> A[Analyze: top moments]
    M --> A
    A --> E[Export: 9:16 captioned clips]
    A --> H[Highlights video: top moments in one 16:9 video]
    E --> UI[App: ranked clip cards]
    H --> UI
    UI --> P[Polish: reasons, clip edges at pauses, timeline]
```

The app was built against fake data from day one, so it never waited for the model.

## Week by week

| Week of | Goal | Main issues | State |
|---|---|---|---|
| **Nov 2** | **Data and building blocks.** Download chat + audio for the five pilot channels (about 5 VODs each). Merge audio download and vertical export. Viewer clips, time windows, chat and audio features. Backend with a fake job; app screens on fake data. | #17, #19, #20, #22, #23, #24, #28, #29, #30, #31, #34, #35 | ✅ Done |
| **Nov 9** | **First numbers and a working app on fake data.** Baselines, evaluation, candidate moments, labels and splits. Captions and export endpoint. App talks to the backend end to end. | #21, #25, #26, #27, #32, #33, #36, #38 | ✅ Done |
| **Nov 16** | **Real VOD in, real clips out.** Training command, dataset v1, logistic regression and LightGBM. Analyze command and real jobs in the app with real media. Highlights video renderer and its button in the app. | #39, #40, #41, #42, #43, #44, #45, #46, #71, #72 | ✅ Done |
| **Nov 23** (Thanksgiving) | **Best scorer in the app, then polish.** Ship the best model, end-to-end test. Then Should items: laughter/scream detector, LLM rerank with reasons, snap clips to speech pauses, timeline view. | #47, #48, #63, #64, #65, #66, #67 | ✅ Done |
| **Nov 30** | **Freeze Wed Dec 2.** Dataset and models if they land, results write-up, taste test, demo prep (due Thu Dec 3, 6:30 pm). | #40–#43, #47, #49, #50, #69 | 🟡 All but the taste test (#69) |
| **Dec 4 – Dec 14** | Demo of Demos (Fri Dec 4), dress rehearsal (Fri Dec 11), Demo Night (Mon Dec 14) | #50 | ✅ Done |

## Milestones

| Milestone | Done when | State |
|---|---|---|
| **M1 Data** | Pilot VODs collected and reusable through the team's chosen storage; chat, audio and viewer clips parsed for each | ✅ 25 VODs (#35) |
| **M2 Baselines** | Baseline hit rate@10 on a held-out streamer, reproducible from one command | ✅ [exp-004](../../experiments/exp-004-baselines/README.md) (#41) |
| **M3 Model + export** | A trained model compared with the baselines; any interval exports as a captioned 9:16 MP4, and a list of moments as a 16:9 highlights video | ✅ The model beat the rules on 10 unseen streamers, narrowly ([exp-012](../../experiments/exp-012-better-ranking/README.md)) |
| **M4 App end to end** | A real VOD goes in, ranked clips and a highlights video come out in the app | ✅ Demo VOD 2941757172 |
| **M5 Demo** | A classmate uses the app without help; results written up honestly | 🟡 Results written up (#49); no classmate run is recorded yet |

## Stretch, after the MVP works

- **Channel tracking (#37):** built. Track channels, queue several VODs at once (#267) and have new ones analyzed automatically while the app is open (#310).
- **Desktop download + website (#70):** the project page (#194, `site/`) and the Windows installer are out. #70 stays open.
- **Hosted deployment:** an optional delivery improvement when useful and affordable. The local setup remains a working development and demo target.
- Video signals, thumbs up/down feedback, Docker. (The facecam-over-gameplay layout, #68, is done.)

## Out of scope this semester

Live clipping, predicting TikTok/Reels views, auto-posting, accounts and payments, mobile app.
