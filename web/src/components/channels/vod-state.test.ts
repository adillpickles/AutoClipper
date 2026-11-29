import { describe, expect, it } from "vitest";

import type {
  ChannelVod,
  Health,
  ProfileSettings,
  Progress,
} from "@/lib/api/types";

import {
  defaultProfileJobOptions,
  isActive,
  isSelectable,
  MISSING_JOB,
  vodHref,
  vodTileState,
  watchedJobIds,
  type TileJob,
} from "./vod-state";

function vod(overrides: Partial<ChannelVod> = {}): ChannelVod {
  return {
    video_id: "9000000003",
    title: "Synthetic stream 3",
    created_at: "2026-10-13T18:00:00Z",
    duration_s: 300,
    thumbnail_url: null,
    url: "https://www.twitch.tv/videos/9000000003",
    view_count: 2890,
    analyzed: false,
    last_job_id: null,
    active_job_id: null,
    ...overrides,
  };
}

function job(overrides: Partial<TileJob> = {}): TileJob {
  return {
    job_id: "job_1",
    state: "queued",
    progress: null,
    queue_position: null,
    ...overrides,
  };
}

const progress = (overrides: Partial<Progress> = {}): Progress => ({
  stage: "downloading_audio",
  stage_index: 4,
  stage_count: 6,
  stage_fraction: null,
  message: "Downloading audio",
  ...overrides,
});

describe("vodTileState", () => {
  it("is idle or analyzed from the listing when no job is known", () => {
    expect(vodTileState(vod(), undefined, {})).toEqual({ kind: "idle" });
    expect(
      vodTileState(
        vod({ analyzed: true, last_job_id: "job_done" }),
        undefined,
        {},
      ),
    ).toEqual({ kind: "analyzed", jobId: "job_done" });
    expect(vodTileState(vod({ analyzed: true }), undefined, {})).toEqual({
      kind: "analyzed",
      jobId: null,
    });
  });

  it("shows an active job from the listing as queued until its status arrives", () => {
    expect(
      vodTileState(vod({ active_job_id: "job_1" }), undefined, {}),
    ).toEqual({ kind: "queued", jobId: "job_1", position: null });
  });

  it("follows the job's status: queued, running, done and failed", () => {
    const listed = vod({ active_job_id: "job_1" });
    expect(
      vodTileState(listed, undefined, {
        job_1: job({ queue_position: 2 }),
      }),
    ).toEqual({ kind: "queued", jobId: "job_1", position: 2 });

    expect(
      vodTileState(listed, undefined, {
        job_1: job({
          state: "running",
          progress: progress({ overall_fraction: 0.564, eta_s: 240 }),
        }),
      }),
    ).toEqual({
      kind: "running",
      jobId: "job_1",
      percent: 56,
      etaS: 240,
      stepLabel: null,
    });

    expect(
      vodTileState(listed, undefined, {
        job_1: job({ state: "running", progress: progress() }),
      }),
    ).toEqual({
      kind: "running",
      jobId: "job_1",
      percent: null,
      etaS: null,
      stepLabel: "Step 4 of 6",
    });

    expect(
      vodTileState(listed, undefined, { job_1: job({ state: "done" }) }),
    ).toEqual({ kind: "analyzed", jobId: "job_1" });
    expect(
      vodTileState(listed, undefined, { job_1: job({ state: "failed" }) }),
    ).toEqual({ kind: "failed", jobId: "job_1" });
  });

  it("prefers a job the page queued over the listing's", () => {
    expect(
      vodTileState(vod({ active_job_id: "job_old" }), "job_new", {
        job_new: job({ job_id: "job_new", state: "running" }),
        job_old: job({ job_id: "job_old" }),
      }).kind,
    ).toBe("running");
  });

  it("falls back to the listing when the job is gone", () => {
    expect(
      vodTileState(vod({ active_job_id: "job_1" }), undefined, {
        job_1: MISSING_JOB,
      }),
    ).toEqual({ kind: "idle" });
  });
});

describe("tile helpers", () => {
  it("opens results, progress or the setup page", () => {
    const listed = vod();
    expect(vodHref(listed, { kind: "idle" })).toBe("/new?vod=9000000003");
    expect(vodHref(listed, { kind: "analyzed", jobId: "job_1" })).toBe(
      "/jobs/job_1/results",
    );
    expect(vodHref(listed, { kind: "analyzed", jobId: null })).toBe(
      "/new?vod=9000000003",
    );
    expect(
      vodHref(listed, { kind: "queued", jobId: "job_2", position: 1 }),
    ).toBe("/jobs/job_2");
    expect(vodHref(listed, { kind: "failed", jobId: "job_3" })).toBe(
      "/new?vod=9000000003",
    );
  });

  it("offers checkboxes only for VODs that can be queued", () => {
    expect(isSelectable({ kind: "idle" })).toBe(true);
    expect(isSelectable({ kind: "failed", jobId: "j" })).toBe(true);
    expect(isSelectable({ kind: "analyzed", jobId: null })).toBe(false);
    expect(isSelectable({ kind: "queued", jobId: "j", position: null })).toBe(
      false,
    );
    expect(
      isActive({
        kind: "running",
        jobId: "j",
        percent: 1,
        etaS: null,
        stepLabel: null,
      }),
    ).toBe(true);
  });

  it("keeps watching unknown, queued and running jobs only", () => {
    expect(
      watchedJobIds(["c", "a", "b", "d", "e", "a"], {
        b: job({ job_id: "b", state: "running" }),
        c: job({ job_id: "c", state: "done" }),
        d: MISSING_JOB,
        e: job({ job_id: "e", state: "failed" }),
      }),
    ).toEqual(["a", "b"]);
  });
});

describe("defaultProfileJobOptions", () => {
  const settings: ProfileSettings = {
    default_profile_id: "clips_highlights",
    profiles: [
      {
        profile_id: "clips",
        name: "Clips",
        builtin: true,
        outputs: { clips: true, highlights: false },
        layout: "stacked",
        caption_style: "classic",
        captions: true,
        clip_length: "auto",
      },
      {
        profile_id: "clips_highlights",
        name: "Clips + highlights",
        builtin: true,
        outputs: { clips: true, highlights: true },
        layout: "screenshare",
        caption_style: "karaoke",
        captions: true,
        clip_length: "long",
      },
    ],
  };
  const health: Health = {
    status: "ok",
    schema_version: "1.2",
    job_runner: "mock",
    captions_available: true,
    caption_styles: ["classic", "karaoke"],
    layouts: ["center_crop", "stacked", "screenshare"],
  };

  it("sends the default profile's options", () => {
    expect(defaultProfileJobOptions(settings, health)).toEqual({
      outputs: { clips: true, highlights: true },
      clip_length: "long",
      captions: true,
      layout: "screenshare",
      caption_style: "karaoke",
    });
  });

  it("leaves out a layout or caption style the server doesn't list", () => {
    expect(
      defaultProfileJobOptions(settings, {
        ...health,
        layouts: ["stacked"],
        caption_styles: undefined,
      }),
    ).toEqual({
      outputs: { clips: true, highlights: true },
      clip_length: "long",
      captions: true,
    });
  });

  it("uses the first profile for an unknown default and nothing without profiles", () => {
    expect(
      defaultProfileJobOptions(
        { ...settings, default_profile_id: "gone" },
        health,
      ).outputs,
    ).toEqual({ clips: true, highlights: false });
    expect(defaultProfileJobOptions(null, health)).toEqual({});
  });
});
