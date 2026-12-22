// @vitest-environment jsdom

// The progress view and the failed view for a YouTube video's analysis (#376).

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FailedState, RunningState } from "@/components/results/running-state";
import { JOB_STAGES } from "@/lib/api/stages";
import type { Job, Progress } from "@/lib/api/types";
import { makeJob, makeSummary } from "@/test/results-page";

const VIDEO_ID = "yt-AbCdEfGhIjK";

afterEach(cleanup);

function progress(stage: string, overrides: Partial<Progress> = {}): Progress {
  const index = JOB_STAGES.findIndex((s) => s.stage === stage) + 1;
  return {
    stage,
    stage_index: index,
    stage_count: 6,
    stage_fraction: null,
    message: JOB_STAGES[index - 1]?.message ?? "",
    overall_fraction: null,
    eta_s: null,
    ...overrides,
  };
}

function running(
  stage: string,
  overrides: Partial<Progress> = {},
  job: Partial<Job> = {},
): Job {
  return makeJob({
    video_id: VIDEO_ID,
    state: "running",
    finished_at: null,
    progress: progress(stage, overrides),
    ...job,
  });
}

const SUMMARY = makeSummary({
  video_id: VIDEO_ID,
  state: "running",
  title: "A YouTube video",
  broadcaster_id: "UCabcdefghijklmnopqrstuv",
  broadcaster_display_name: "Some Channel",
});

const steps = () =>
  within(screen.getByRole("list", { name: "Analysis steps" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "");

describe("a YouTube video's progress", () => {
  it("says what each step does for a YouTube video", () => {
    render(
      <RunningState job={running("downloading_audio")} summary={SUMMARY} />,
    );

    const [fetch, chat, audio, analyze] = steps();
    expect(fetch).toContain("Video details and Most replayed data");
    expect(chat).toContain("The chat replay, when the video has one");
    expect(audio).toContain("Downloading the video");
    expect(analyze).toContain("Chat, Most replayed data and audio");
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Downloading the video",
    );
    expect(screen.getByTestId("progress-announcer").textContent).toBe(
      "Audio: downloading the video",
    );
    expect(
      screen
        .getByRole("link", { name: /watch the video on youtube/i })
        .getAttribute("href"),
    ).toBe("https://www.youtube.com/watch?v=AbCdEfGhIjK");
  });

  it("says an uploaded file is converted, not that the video downloads", () => {
    render(
      <RunningState
        job={running(
          "downloading_audio",
          { message: "Converting the video's audio" },
          { video_path: null, video_source: "upload" },
        )}
        summary={SUMMARY}
      />,
    );

    expect(screen.getByTestId("job-step").textContent).toBe(
      "Converting the video's audio",
    );
    expect(screen.getByTestId("progress-announcer").textContent).toBe(
      "Audio: converting the video's audio",
    );
  });

  it("says on the Fetch step when YouTube had no Most replayed data", () => {
    render(
      <RunningState
        job={running(
          "downloading_audio",
          {},
          {
            warnings: [
              {
                code: "most_replayed_missing",
                message:
                  "YouTube has no Most replayed data for this video, so its loudest moments are ranked.",
              },
            ],
          },
        )}
        summary={SUMMARY}
      />,
    );

    expect(steps()[0]).toContain("Most replayed data not available");
  });

  it("names the video by its YouTube ID until its title is known", () => {
    render(<RunningState job={running("resolving_vod")} summary={null} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "YouTube video AbCdEfGhIjK",
    );
    expect(document.body.textContent).not.toContain("yt-");
  });

  it("doesn't link a YouTube channel to a Twitch login's analyses", () => {
    render(
      <RunningState job={running("downloading_audio")} summary={SUMMARY} />,
    );

    expect(
      screen
        .getByRole("link", { name: "Some Channel's analyses in the Library" })
        .getAttribute("href"),
    ).toBe("/library?channel=yt%3AUCabcdefghijklmnopqrstuv");
  });
});

describe("a failed YouTube analysis", () => {
  function renderFailed(job: Job) {
    render(
      <FailedState
        job={job}
        summary={null}
        onRetry={vi.fn()}
        retrying={false}
        retryError={null}
      />,
    );
  }

  it("calls it a video, in the fallback message and the way out", () => {
    renderFailed(
      makeJob({
        video_id: VIDEO_ID,
        state: "failed",
        progress: progress("resolving_vod"),
        error: null,
      }),
    );

    expect(
      screen.getByText("Something went wrong while analyzing this video."),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Analyze another video" }),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "YouTube video AbCdEfGhIjK",
    );
    expect(document.body.textContent).not.toContain("VOD");
  });

  it("keeps a Twitch VOD's words", () => {
    renderFailed(
      makeJob({
        state: "failed",
        progress: progress("resolving_vod"),
        error: null,
      }),
    );

    expect(
      screen.getByText("Something went wrong while analyzing this VOD."),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Analyze another VOD" }),
    ).toBeTruthy();
  });
});
