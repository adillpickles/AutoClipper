// @vitest-environment jsdom

// A YouTube video's timeline player (#376). It plays the copy the analysis downloaded, which the
// server prepares for playback on the first request and reports as `preparing` until it's ready
// (api-contract.md § 5.1). Nothing else can play a YouTube video here, so the player waits for
// that copy and asks again by itself.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StreamTimeline } from "@/components/stream-timeline";
import type { Candidate, CandidateMedia } from "@/lib/api/types";

import { MAX_PREPARING_POLLS, PREVIEW_RETRY_MS } from "./use-preview-media";

const api = vi.hoisted(() => ({
  getCandidateMedia: vi.fn(),
  getHealth: vi.fn(),
  getJob: vi.fn(),
  resolveUrl: vi.fn((url: string) => `http://api.test${url}`),
}));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getApiClient: () => api,
  isMockMode: () => false,
}));

const twitch = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock("@/components/timeline/twitch-embed", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadTwitchEmbed: twitch.load,
}));

const YOUTUBE_ID = "yt-AbCdEfGhIjK";

const CANDIDATES: Candidate[] = [
  {
    candidate_id: "c001",
    rank: 1,
    score: 3.4,
    start_s: 118,
    end_s: 148,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: ["audio_rms_max_z"],
    title: "Most replayed moment",
  },
  {
    candidate_id: "c002",
    rank: 2,
    score: 2.9,
    start_s: 260,
    end_s: 290,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: ["audio_rms_max_z"],
    title: "Often replayed",
  },
];

function media(
  candidateId: string,
  videoId: string,
  preview: Partial<CandidateMedia["preview"]>,
): CandidateMedia {
  return {
    job_id: "job_1",
    candidate_id: candidateId,
    video_id: videoId,
    preview: {
      status: "available",
      kind: "video_file",
      url: "/api/v1/media/med_whole",
      media_start_s: 0,
      media_end_s: 360,
      reason: null,
      message: null,
      ...preview,
    },
    export: {
      status: "available",
      reason: null,
      message: null,
      min_start_s: 0,
      max_end_s: 360,
      max_duration_s: 90,
      layouts: ["center_crop"],
    },
  };
}

const PREPARING = {
  status: "preparing",
  kind: null,
  url: null,
  media_start_s: null,
  media_end_s: null,
  message: "Preparing the video for playback…",
} as const;

function useJob(videoId: string, videoPath: string | null = null) {
  api.getHealth.mockResolvedValue({ status: "ok", job_runner: "pipeline" });
  api.getJob.mockResolvedValue({
    job_id: "job_1",
    video_id: videoId,
    video_path: videoPath,
  });
}

function answer(videoId: string, preview: Partial<CandidateMedia["preview"]>) {
  api.getCandidateMedia.mockImplementation((_job: string, id: string) =>
    Promise.resolve(media(id, videoId, preview)),
  );
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

/** Let `ms` pass, with the timers and requests that fall due. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

const playerMode = () => screen.getByTestId("vod-player").dataset.mode;
const frameText = () =>
  screen.queryByTestId("vod-player-message")?.textContent ?? "";

function renderTimeline() {
  return render(
    <StreamTimeline
      jobId="job_1"
      durationS={360}
      candidates={CANDIDATES}
      selectedId={null}
      onOpen={() => {}}
    />,
  );
}

describe("a YouTube video's timeline player", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    api.getCandidateMedia.mockReset();
    twitch.load.mockReset();
    twitch.load.mockRejectedValue(new Error("never loaded in tests"));
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
      Promise.resolve(),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("waits while the video is prepared, then plays it without being asked again", async () => {
    useJob(YOUTUBE_ID);
    answer(YOUTUBE_ID, PREPARING);
    renderTimeline();
    await settle();

    // Still being prepared: the player is loading, it hasn't failed.
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);
    expect(playerMode()).toBe("pending");
    expect(frameText()).toBe("");
    expect(screen.queryByText(/can't play here/)).toBeNull();

    // Ready now. Nobody hovers or presses anything: the player asks again by itself.
    answer(YOUTUBE_ID, {});
    await wait(PREVIEW_RETRY_MS + 100);

    expect(playerMode()).toBe("file");
    expect(
      screen.getByTestId("vod-player-video").getAttribute("src"),
    ).toContain("/api/v1/media/med_whole");
    expect(screen.queryByTestId("vod-player-note")).toBeNull();
    expect(twitch.load).not.toHaveBeenCalled();

    // Ready stops the polling: no further asks while the timeline stays open.
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(2);
    await wait(PREVIEW_RETRY_MS * 3);
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(2);
  });

  it("stops polling a copy that stays in preparation after the cap, and asks again on Try again", async () => {
    useJob(YOUTUBE_ID);
    answer(YOUTUBE_ID, PREPARING);
    renderTimeline();
    await settle();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);

    for (let i = 1; i < MAX_PREPARING_POLLS; i += 1) {
      await wait(PREVIEW_RETRY_MS + 100);
    }
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(MAX_PREPARING_POLLS);

    // At the cap: no more asks, and the player shows the slow message with Try again.
    await wait(PREVIEW_RETRY_MS * 10);
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(MAX_PREPARING_POLLS);
    expect(playerMode()).toBe("none");
    expect(frameText()).toContain("taking too long");

    // "Try again" starts asking again; a ready answer then plays the copy.
    answer(YOUTUBE_ID, {});
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(
      MAX_PREPARING_POLLS + 1,
    );
    expect(playerMode()).toBe("file");
  });

  it("says the video is taking long when it's still being prepared, and plays it once ready", async () => {
    useJob(YOUTUBE_ID);
    answer(YOUTUBE_ID, PREPARING);
    renderTimeline();
    await settle();

    // A long conversion: the player stops waiting, and says why, not that the copy can't play.
    await wait(13_000);
    expect(playerMode()).toBe("none");
    expect(frameText()).toContain("taking too long");
    expect(frameText()).not.toContain("can't play here");

    answer(YOUTUBE_ID, {});
    await wait(PREVIEW_RETRY_MS + 100);
    expect(playerMode()).toBe("file");
  });

  it("stops asking once the page is gone", async () => {
    useJob(YOUTUBE_ID);
    answer(YOUTUBE_ID, PREPARING);
    const view = renderTimeline();
    await settle();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);

    view.unmount();
    await wait(PREVIEW_RETRY_MS * 3);
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);
  });

  it("says so when the downloaded copy is gone", async () => {
    useJob(YOUTUBE_ID);
    answer(YOUTUBE_ID, {
      status: "unavailable",
      kind: null,
      url: null,
      media_start_s: null,
      media_end_s: null,
      reason: "local_file_missing",
    });
    renderTimeline();
    await settle();

    expect(playerMode()).toBe("none");
    expect(frameText()).toContain("can't play here");
  });

  it("leaves a Twitch job's local file as it was: Twitch plays while the file is prepared", async () => {
    twitch.load.mockReturnValue(new Promise(() => {}));
    useJob("2345678901", "D:/videos/stream.mp4");
    answer("2345678901", PREPARING);
    renderTimeline();
    await settle();

    expect(playerMode()).toBe("twitch");
    // And it isn't polled: the next ask waits for the next visit to the track.
    await wait(PREVIEW_RETRY_MS * 3);
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(1);
  });
});
