// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FailedState,
  retryMayHelp,
  RunningState,
} from "@/components/results/running-state";
import { JOB_STAGES } from "@/lib/api/stages";
import type { Job, JobSummary, Progress } from "@/lib/api/types";
import { makeJob, makeSummary } from "@/test/results-page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

function running(stage: string, overrides: Partial<Progress> = {}): Job {
  return makeJob({
    state: "running",
    finished_at: null,
    progress: progress(stage, overrides),
  });
}

const SUMMARY = makeSummary({
  state: "running",
  thumbnail_url: "/thumb.jpg",
  broadcaster_login: "user_001",
});

/** Act as if the user asked for reduced motion. */
function preferReducedMotion() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

/** Each step as read: its label, what it says, its percentage and its status. */
function steps() {
  return within(screen.getByRole("list", { name: "Analysis steps" }))
    .getAllByRole("listitem")
    .map((item) =>
      Array.from(item.querySelectorAll("p > span"), (part) =>
        part.textContent?.trim(),
      )
        .filter(Boolean)
        .join(" ")
        .replace(" ,", ","),
    );
}

describe("RunningState", () => {
  it("shows the five steps, the current one with its percentage", () => {
    render(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.42, eta_s: 250 })}
        summary={SUMMARY}
      />,
    );
    expect(steps()).toEqual([
      "Fetch VOD details and viewer clips, done",
      "Chat The chat replay, done",
      "Audio Downloading the stream's audio 42%, in progress",
      "Analyze Chat and audio, every few seconds, not started",
      "Render Your top 10 clips, not started",
    ]);
    const current = screen
      .getAllByRole("listitem")
      .find((item) => item.getAttribute("aria-current") === "step");
    expect(current?.textContent).toContain("Audio");
    const bar = screen.getByRole("progressbar", { name: "Audio progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Downloading the stream's audio",
    );
  });

  it("says which part of the VOD it analyzes, when it isn't the whole stream", () => {
    const job = running("downloading_audio");
    const { rerender } = render(
      <RunningState
        job={{
          ...job,
          options: {
            ...job.options!,
            range_start_s: 1800,
            range_end_s: 3000,
          },
        }}
        summary={{ ...SUMMARY, duration_s: 18202 }}
      />,
    );
    expect(screen.getByTestId("analysis-range").textContent).toBe(
      "Analyzing 30:00–50:00 (20 min)",
    );
    // A range asked to end past the VOD ends with it, as the worker ranks it.
    rerender(
      <RunningState
        job={{
          ...job,
          options: { ...job.options!, range_start_s: 120, range_end_s: 10000 },
        }}
        summary={{ ...SUMMARY, duration_s: 360 }}
      />,
    );
    expect(screen.getByTestId("analysis-range").textContent).toBe(
      "Analyzing 2:00–6:00 (4 min)",
    );
    rerender(<RunningState job={job} summary={SUMMARY} />);
    expect(screen.queryByTestId("analysis-range")).toBeNull();
  });

  it("shows a sliding bar without a percentage when the step isn't measured", () => {
    render(
      <RunningState job={running("downloading_audio")} summary={SUMMARY} />,
    );
    const bar = screen.getByRole("progressbar", { name: "Audio progress" });
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-valuetext")).toBe("In progress");
    expect(screen.queryByText(/\d+%/)).toBeNull();
  });

  it("shows the VOD once: a big poster that opens it, and the title as the heading", () => {
    render(
      <RunningState job={running("downloading_chat")} summary={SUMMARY} />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Synthetic stream 1",
    );
    expect(screen.getAllByText("Synthetic stream 1")).toHaveLength(1);
    expect(
      screen
        .getByRole("link", { name: /watch the vod on twitch/i })
        .getAttribute("href"),
    ).toBe("https://www.twitch.tv/videos/9000000001");
    // The channel leads to its analyses in the library, named as the finished header names it.
    expect(
      screen
        .getByRole("link", { name: "user_001's analyses in the Library" })
        .getAttribute("href"),
    ).toBe("/library?channel=user_001");
    // The length: a chip on the poster, and a line for screen readers.
    expect(screen.getByText("6:00")).toBeTruthy();
    expect(screen.getByText("6:00 long").className).toContain("sr-only");
  });

  it("names the VOD by its ID until the title is known", () => {
    render(<RunningState job={running("resolving_vod")} summary={null} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "VOD 9000000001",
    );
  });

  it("draws the current step on the thumbnail", () => {
    const { rerender } = render(
      <RunningState job={running("downloading_chat")} summary={SUMMARY} />,
    );
    const scene = screen.getByTestId("stage-scene");
    expect(scene.dataset.step).toBe("chat");
    expect(scene.dataset.animated).toBe("true");
    // Chat reads as chat: message lines scrolling up, not bars like the audio's.
    const chat = within(scene).getByTestId("chat-scene");
    expect(chat.firstElementChild?.className).toContain("progress-chat-scroll");
    expect(chat.firstElementChild?.childElementCount).toBe(14);
    expect(scene.getAttribute("aria-hidden")).toBe("true");
    rerender(<RunningState job={running("ranking")} summary={SUMMARY} />);
    expect(screen.getByTestId("stage-scene").dataset.step).toBe("analyze");
  });

  it("holds the chat lines still with reduced motion", () => {
    preferReducedMotion();
    render(
      <RunningState job={running("downloading_chat")} summary={SUMMARY} />,
    );
    const chat = screen.getByTestId("chat-scene");
    expect(chat.firstElementChild?.className).not.toContain(
      "progress-chat-scroll",
    );
  });

  it("holds still with reduced motion and says the same", () => {
    preferReducedMotion();
    render(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.42 })}
        summary={SUMMARY}
      />,
    );
    expect(screen.getByTestId("stage-scene").dataset.animated).toBe("false");
    expect(screen.getByText("42%")).toBeTruthy();
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Downloading the stream's audio",
    );
  });

  it("says about how long is left, and doesn't jump up and down between polls", () => {
    const { rerender } = render(
      <RunningState
        job={running("downloading_chat", { eta_s: 240 })}
        summary={SUMMARY}
      />,
    );
    const estimate = () =>
      screen.queryByTestId("job-estimate")?.textContent ?? null;
    expect(estimate()).toBe("About 4 min left");
    // Each poll brings a new job object; a small rise doesn't show.
    rerender(
      <RunningState
        job={running("downloading_chat", { eta_s: 275 })}
        summary={SUMMARY}
      />,
    );
    expect(estimate()).toBe("About 4 min left");
    rerender(
      <RunningState
        job={running("downloading_chat", { eta_s: 190 })}
        summary={SUMMARY}
      />,
    );
    expect(estimate()).toBe("About 3 min left");
    // A much longer estimate shows once three polls agree.
    for (const shown of [
      "About 3 min left",
      "About 3 min left",
      "About 15 min left",
    ]) {
      rerender(
        <RunningState
          job={running("downloading_audio", { eta_s: 780 })}
          summary={SUMMARY}
        />,
      );
      expect(estimate()).toBe(shown);
    }
  });

  it("never moves a step's bar backwards", () => {
    const { rerender } = render(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.6 })}
        summary={SUMMARY}
      />,
    );
    const percent = () =>
      screen
        .getByRole("progressbar", { name: "Audio progress" })
        .getAttribute("aria-valuenow");
    expect(percent()).toBe("60");
    // A dip, or a poll without a share, keeps the highest so far.
    rerender(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.55 })}
        summary={SUMMARY}
      />,
    );
    expect(percent()).toBe("60");
    rerender(
      <RunningState job={running("downloading_audio")} summary={SUMMARY} />,
    );
    expect(percent()).toBe("60");
    rerender(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.7 })}
        summary={SUMMARY}
      />,
    );
    expect(percent()).toBe("70");
    // Fetch's second stage carries on from its first.
    rerender(
      <RunningState
        job={running("resolving_vod", { stage_fraction: 0.8 })}
        summary={SUMMARY}
      />,
    );
    const fetch = () =>
      screen
        .getByRole("progressbar", { name: "Fetch progress" })
        .getAttribute("aria-valuenow");
    expect(fetch()).toBe("40");
    rerender(
      <RunningState
        job={running("fetching_clips", { stage_fraction: 0.1 })}
        summary={SUMMARY}
      />,
    );
    expect(fetch()).toBe("55");
  });

  it("doesn't say 100% while the step is still running", () => {
    render(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.997 })}
        summary={SUMMARY}
      />,
    );
    expect(screen.getByText("99%")).toBeTruthy();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("says a job with its own video converts its audio", () => {
    render(
      <RunningState
        job={{
          ...running("downloading_audio"),
          video_path: "D:/vods/stream.mp4",
        }}
        summary={SUMMARY}
      />,
    );
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Converting the video's audio",
    );
  });

  it("shows no estimate when the server has none", () => {
    render(
      <RunningState job={running("downloading_chat")} summary={SUMMARY} />,
    );
    expect(screen.queryByTestId("job-estimate")).toBeNull();
    expect(screen.queryByText(/left$/)).toBeNull();
  });

  it("says where a queued job is in line, with every step still to come", () => {
    render(
      <RunningState
        job={makeJob({
          state: "queued",
          started_at: null,
          finished_at: null,
          queue_position: 2,
        })}
        summary={SUMMARY}
      />,
    );
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Queued · 2nd in line",
    );
    expect(steps().every((text) => text?.endsWith("not started"))).toBe(true);
    expect(screen.queryByTestId("stage-scene")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("announces step changes politely, not percentages", () => {
    const { rerender } = render(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.2 })}
        summary={SUMMARY}
      />,
    );
    const announcer = screen.getByTestId("progress-announcer");
    expect(announcer.getAttribute("aria-live")).toBe("polite");
    expect(announcer.textContent).toBe("Audio: downloading the stream's audio");
    rerender(
      <RunningState
        job={running("downloading_audio", { stage_fraction: 0.6 })}
        summary={SUMMARY}
      />,
    );
    expect(announcer.textContent).toBe("Audio: downloading the stream's audio");
    rerender(
      <RunningState job={running("computing_features")} summary={SUMMARY} />,
    );
    expect(announcer.textContent).toBe(
      "Analyze: finding the moments that stand out",
    );
  });

  it("copes with a stage it doesn't know", () => {
    render(
      <RunningState
        job={makeJob({
          state: "running",
          finished_at: null,
          progress: {
            stage: "transcribing_speech",
            stage_index: 5,
            stage_count: 7,
            stage_fraction: null,
            message: "Listening for words",
          },
        })}
        summary={SUMMARY}
      />,
    );
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Listening for words",
    );
    expect(screen.getByTestId("stage-scene").dataset.step).toBe("audio");
  });

  it("says when a finished step lost a signal", () => {
    render(
      <RunningState
        job={{
          ...running("downloading_audio"),
          warnings: [{ code: "chat_missing", message: "No chat." }],
        }}
        summary={SUMMARY}
      />,
    );
    expect(steps()[1]).toBe("Chat No chat replay for this VOD, done");
  });

  it("keeps the Render step as the plan while the analysis runs", () => {
    const render_ = (state: "queued" | "running") => ({
      render_id: `r-${state}`,
      kind: "export" as const,
      candidate_id: "c001",
      state,
      file_available: false,
      download_url: null,
      duration_s: null,
      created_at: "2026-11-20T12:00:00Z",
      finished_at: null,
    });
    // The job renders nothing until its analysis is done, when the results page takes over
    // and counts the clips as they finish; renders in the summary aren't the step's.
    const summary: JobSummary = {
      ...SUMMARY,
      exports: [render_("running"), render_("queued")],
    };
    render(<RunningState job={running("ranking")} summary={summary} />);
    expect(steps()[4]).toBe("Render Your top 10 clips, not started");
  });
});

describe("FailedState", () => {
  function renderFailed(job: Job, retryError: string | null = null) {
    const onRetry = vi.fn();
    render(
      <FailedState
        job={job}
        summary={SUMMARY}
        onRetry={onRetry}
        retrying={false}
        retryError={retryError}
      />,
    );
    return onRetry;
  }

  it("marks the step it stopped at, says what went wrong and leads with Try again", () => {
    const onRetry = renderFailed(
      makeJob({
        state: "failed",
        progress: progress("downloading_audio"),
        error: {
          code: "upstream_unavailable",
          message: "Twitch kept failing. Try again later.",
          details: null,
        },
      }),
    );
    expect(steps()[2]).toBe(
      "Audio Stopped while downloading the stream's audio, failed",
    );
    const alert = screen.getByRole("alert");
    expect(
      within(alert).getByRole("heading", {
        name: "The analysis stopped at the Audio step",
      }),
    ).toBeTruthy();
    expect(alert.textContent).toContain("Twitch kept failing.");
    // Only the heading and the message are the alert: the buttons sit outside it, so pressing
    // one doesn't make a screen reader read the whole block again.
    expect(within(alert).queryByRole("button")).toBeNull();
    const block = screen.getByRole("region", {
      name: "The analysis stopped at the Audio step",
    });
    const tryAgain = within(block).getByRole("button", { name: "Try again" });
    expect(tryAgain.className).toContain("bg-primary");
    fireEvent.click(tryAgain);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("stage-scene")).toBeNull();
  });

  it("leads with another VOD when trying again won't help", () => {
    renderFailed(
      makeJob({
        state: "failed",
        error: {
          code: "vod_unavailable",
          message: "This VOD isn't available on Twitch.",
          details: null,
        },
      }),
    );
    const alert = screen.getByRole("alert");
    expect(within(alert).getByRole("heading").textContent).toBe(
      "The analysis stopped",
    );
    expect(within(alert).queryByRole("link")).toBeNull();
    const block = screen.getByRole("region", { name: "The analysis stopped" });
    const another = within(block).getByRole("link", {
      name: "Analyze another VOD",
    });
    const tryAgain = within(block).getByRole("button", { name: "Try again" });
    expect(another.className).toContain("bg-primary");
    expect(
      another.compareDocumentPosition(tryAgain) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("says when a new analysis couldn't start", () => {
    renderFailed(
      makeJob({
        state: "failed",
        error: {
          code: "internal_error",
          message: "Something broke.",
          details: null,
        },
      }),
      "The server didn't answer.",
    );
    // Its own alert, so a failed re-analysis announces only that line.
    const [stopped, retry] = screen.getAllByRole("alert");
    expect(retry.textContent).toBe("The server didn't answer.");
    expect(stopped.textContent).not.toContain("The server didn't answer.");
  });
});

describe("retryMayHelp", () => {
  it("is false only for failures that would happen again", () => {
    expect(retryMayHelp({ error: null })).toBe(true);
    expect(
      retryMayHelp({
        error: { code: "upstream_unavailable", message: "", details: null },
      }),
    ).toBe(true);
    expect(
      retryMayHelp({
        error: { code: "something_new", message: "", details: null },
      }),
    ).toBe(true);
    expect(
      retryMayHelp({
        error: { code: "no_usable_signals", message: "", details: null },
      }),
    ).toBe(false);
  });
});
