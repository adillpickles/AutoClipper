// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import {
  createSampleClient,
  matchesSampleExport,
  sampleSetCuration,
  setSampleRendersUnchanged,
  sliceTimeline,
  type SampleIndex,
  type SampleJob,
} from "@/lib/api/sample";
import type {
  ClipTimeline,
  CreateExportRequest,
  Export,
  JobSummary,
} from "@/lib/api/types";
import { closeSampleNote } from "@/lib/sample-mode";
import { BUILTIN_PROFILES, DEFAULT_PROFILE_SETTINGS } from "@/lib/profiles";

const T = "2026-12-04T00:00:00Z";

function summary(
  jobId: string,
  overrides: Partial<JobSummary> = {},
): JobSummary {
  return {
    job_id: jobId,
    video_id: "9000",
    video_path: null,
    state: "done",
    progress: null,
    title: "Stream A",
    broadcaster_id: "1",
    broadcaster_display_name: "Synthetic",
    duration_s: 3600,
    thumbnail_url: `media/${jobId}/thumbnail.jpg`,
    candidate_count: 2,
    result_available: true,
    export_count: 1,
    missing_export_count: 0,
    highlights_count: 1,
    missing_highlights_count: 0,
    exports: [
      {
        render_id: `exp_${jobId}`,
        kind: "export",
        candidate_id: "c001",
        state: "done",
        file_available: true,
        download_url: `media/${jobId}/c001.mp4`,
        duration_s: 30,
        created_at: T,
        finished_at: T,
        automatic: true,
      },
    ],
    highlights: [
      {
        render_id: `hl_${jobId}`,
        kind: "highlights",
        candidate_id: null,
        state: "done",
        file_available: true,
        download_url: `media/${jobId}/highlights.mp4`,
        duration_s: 60,
        created_at: T,
        finished_at: T,
        automatic: true,
      },
    ],
    warning_count: 0,
    error: null,
    created_at: T,
    started_at: T,
    updated_at: T,
    finished_at: T,
    broadcaster_login: "synthetic",
    profile_image_url: "media/avatar.jpg",
    ...overrides,
  };
}

const SAVED: Export = {
  export_id: "exp_job_a",
  job_id: "job_a",
  candidate_id: "c001",
  video_id: "9000",
  start_s: 100,
  end_s: 130,
  layout: "stacked",
  captions: true,
  state: "done",
  progress: null,
  error: null,
  download_url: "media/job_a/c001.mp4",
  caption_style: "classic",
  caption_options: null,
  created_at: T,
  started_at: T,
  updated_at: T,
  finished_at: T,
};

const TIMELINE: ClipTimeline = {
  status: "ready",
  message: null,
  start_s: 96,
  end_s: 134,
  step_s: 0.5,
  waveform: Array.from({ length: 76 }, (_, i) => i / 76),
  chat: Array.from({ length: 76 }, (_, i) => i),
  filmstrip: {
    status: "ready",
    url: "media/job_a/c001-filmstrip.jpg",
    frame_count: 2,
    frame_times_s: [100, 120],
    tile_width: 160,
    tile_height: 90,
  },
};

function sampleJob(overrides: Partial<SampleJob> = {}): SampleJob {
  return {
    job: {
      job_id: "job_a",
      video_id: "9000",
      video_path: null,
      state: "done",
      progress: null,
      warnings: [],
      error: null,
      created_at: T,
      started_at: T,
      updated_at: T,
      finished_at: T,
    },
    result: {
      schema_version: "1.1",
      generated_at: T,
      vod: {
        video_id: "9000",
        title: "Stream A",
        broadcaster_id: "1",
        broadcaster_display_name: "Synthetic",
        duration_s: 3600,
        created_at: T,
      },
      scorer: { kind: "heuristic", name: "chat_loudness", run_id: null },
      n_viewer_clips_total: 0,
      warnings: [],
      candidates: [
        {
          candidate_id: "c002",
          rank: 2,
          score: 1,
          start_s: 200,
          end_s: 230,
          source: "discovered",
          n_viewer_clips: 0,
          top_signals: [],
        },
        {
          candidate_id: "c001",
          rank: 1,
          score: 2,
          start_s: 100,
          end_s: 130,
          source: "discovered",
          n_viewer_clips: 0,
          top_signals: [],
        },
      ],
    },
    candidates: {
      c001: {
        media: {
          job_id: "job_a",
          candidate_id: "c001",
          video_id: "9000",
          preview: {
            status: "available",
            kind: "video_file",
            url: "media/job_a/c001-source.mp4",
            media_start_s: 96,
            media_end_s: 134,
            reason: null,
            message: null,
          },
          export: {
            status: "available",
            reason: null,
            message: null,
            min_start_s: 96,
            max_end_s: 134,
            max_duration_s: 90,
            layouts: ["center_crop", "stacked"],
          },
        },
        framing: {
          status: "ready",
          source_width: 1920,
          source_height: 1080,
          facecam: null,
          facecam_source: null,
          default_layout: "center_crop",
          stacked_facecam_fraction: 0.35,
          message: null,
        },
        timeline: TIMELINE,
        captions: {
          status: "ready",
          export_id: "exp_job_a",
          start_s: 100,
          end_s: 130,
          lines: [],
        },
        export: SAVED,
      },
    },
    ...overrides,
  };
}

const INDEX: SampleIndex = {
  format: 2,
  generated_at: T,
  jobs: [summary("job_a")],
};

function fakeFetch(
  index: SampleIndex = INDEX,
  job: SampleJob = sampleJob(),
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/sample/index.json") return Response.json(index);
    if (url === "/sample/jobs/job_a.json") return Response.json(job);
    return new Response("Not found", { status: 404 });
  }) as unknown as typeof fetch;
}

const request = (
  overrides: Partial<CreateExportRequest> = {},
): CreateExportRequest => ({
  job_id: "job_a",
  candidate_id: "c001",
  start_s: 100,
  end_s: 130,
  layout: "stacked",
  captions: true,
  caption_style: "classic",
  ...overrides,
});

afterEach(() => {
  closeSampleNote();
  setSampleRendersUnchanged(false);
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("sample data adapters under hostile data", () => {
  it("resolves highlights download URLs under the sample base too", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const list = await client.listJobs();
    const item = list.items[0];
    expect(item.thumbnail_url).toBe("/sample/media/job_a/thumbnail.jpg");
    expect(item.profile_image_url).toBe("/sample/media/avatar.jpg");
    expect(item.exports[0].download_url).toBe("/sample/media/job_a/c001.mp4");
    expect(item.highlights[0].download_url).toBe(
      "/sample/media/job_a/highlights.mp4",
    );

    const mixed = summary("job_b", {
      thumbnail_url: "https://cdn.example/t.jpg",
      profile_image_url: null,
      exports: [{ ...summary("job_b").exports[0], download_url: null }],
      highlights: [
        { ...summary("job_b").highlights[0], download_url: "/already/h.mp4" },
      ],
    });
    const client2 = createSampleClient({
      fetchImpl: vi.fn(async (input: RequestInfo | URL) =>
        String(input) === "/sample/index.json"
          ? Response.json({ ...INDEX, jobs: [mixed] })
          : new Response("", { status: 404 }),
      ) as unknown as typeof fetch,
    });
    const item2 = (await client2.listJobs()).items[0];
    expect(item2.thumbnail_url).toBe("https://cdn.example/t.jpg");
    expect(item2.profile_image_url).toBeNull();
    expect(item2.exports[0].download_url).toBeNull();
    expect(item2.highlights[0].download_url).toBe("/already/h.mp4");
  });

  it("lists a summary that omits highlights", async () => {
    const { highlights: _highlights, ...withoutHighlights } = summary("job_a");
    void _highlights;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/sample/index.json"
        ? Response.json({ ...INDEX, jobs: [withoutHighlights] })
        : new Response("", { status: 404 }),
    ) as unknown as typeof fetch;
    const client = createSampleClient({ fetchImpl });
    const list = await client.listJobs();
    expect(list.items[0].job_id).toBe("job_a");
    expect(list.items[0].highlights).toEqual([]);
    expect(list.items[0].exports[0].download_url).toBe(
      "/sample/media/job_a/c001.mp4",
    );
  });

  it("slices a timeline with a missing waveform or no lanes at all", () => {
    const noWave: ClipTimeline = { ...TIMELINE, waveform: null };
    const cut = sliceTimeline(noWave, { start_s: 96, end_s: 100 });
    expect(cut.start_s).toBe(96);
    expect(cut.end_s).toBe(100);
    expect(cut.waveform).toBeNull();
    expect(cut.chat).toHaveLength(8);
    expect(cut.chat?.[0]).toBe(0);

    const empty: ClipTimeline = {
      ...TIMELINE,
      waveform: null,
      chat: null,
    };
    const emptyCut = sliceTimeline(empty, { start_s: 96, end_s: 100 });
    expect(emptyCut.start_s).toBe(96);
    expect(emptyCut.end_s).toBe(100);
    expect(sliceTimeline(TIMELINE)).toBe(TIMELINE);
    expect(sliceTimeline(TIMELINE, { start_s: 0, end_s: 999 })).toBe(TIMELINE);
    expect(sliceTimeline(TIMELINE, { start_s: 120, end_s: 110 })).toBe(
      TIMELINE,
    );
    expect(
      sliceTimeline({ ...TIMELINE, step_s: 0 }, { start_s: 100, end_s: 110 }),
    ).toEqual({ ...TIMELINE, step_s: 0 });
    const tail = sliceTimeline(TIMELINE, { start_s: 130, end_s: 200 });
    expect(tail.start_s).toBe(130);
    expect(tail.end_s).toBe(134);
    expect(tail.waveform?.length).toBe(8);
  });

  it("slices a timeline whose span ends in a partial step", () => {
    const partial: ClipTimeline = {
      ...TIMELINE,
      end_s: 134.2,
      waveform: Array.from({ length: 77 }, (_, i) => i / 77),
      chat: Array.from({ length: 77 }, (_, i) => i),
    };
    const cut = sliceTimeline(partial, { start_s: 96, end_s: 134 });
    expect(cut).not.toBe(partial);
    expect(cut.start_s).toBe(96);
    expect(cut.end_s).toBe(134);
    expect(cut.waveform).toHaveLength(76);
    expect(cut.chat).toHaveLength(76);
    expect(sliceTimeline(partial, { start_s: 96, end_s: 134.2 })).toBe(partial);
    expect(sliceTimeline(partial, { start_s: 0, end_s: 999 })).toBe(partial);
  });

  it("returns candidates in rank order even when the stored array is unsorted", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const result = await client.getResult("job_a");
    expect(result.candidates.map((c) => c.candidate_id)).toEqual([
      "c001",
      "c002",
    ]);
    expect(result.candidates.map((c) => c.rank)).toEqual([1, 2]);
  });

  it("ignores corrupt stored profiles instead of returning them", async () => {
    for (const raw of [
      "not json",
      "null",
      "42",
      '"text"',
      "[]",
      '{"profiles":"x","default_profile_id":"clips"}',
      '{"profiles":[],"default_profile_id":"clips"}',
      '{"profiles":[],"default_profile_id":42}',
    ]) {
      window.localStorage.setItem("autoclipper.sample.profiles", raw);
      const client = createSampleClient({ fetchImpl: fakeFetch() });
      await expect(client.getProfiles()).resolves.toEqual(
        DEFAULT_PROFILE_SETTINGS,
      );
    }
    const valid = {
      profiles: [{ ...BUILTIN_PROFILES[0], name: "Mine" }],
      default_profile_id: "clips",
    };
    window.localStorage.setItem(
      "autoclipper.sample.profiles",
      JSON.stringify(valid),
    );
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    await expect(client.getProfiles()).resolves.toEqual(valid);
  });

  it("maps network failures, HTTP errors and non-JSON bodies to sample_unavailable", async () => {
    const cases: Array<[typeof fetch, number]> = [
      [
        vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch,
        503,
      ],
      [
        vi.fn(
          async () => new Response("missing", { status: 404 }),
        ) as unknown as typeof fetch,
        503,
      ],
      [
        vi.fn(
          async () => new Response("boom", { status: 500 }),
        ) as unknown as typeof fetch,
        500,
      ],
      [
        vi.fn(
          async () =>
            new Response("<html>not json</html>", {
              status: 200,
              headers: { "Content-Type": "text/html" },
            }),
        ) as unknown as typeof fetch,
        503,
      ],
    ];
    for (const [fetchImpl, status] of cases) {
      const client = createSampleClient({ fetchImpl });
      await expect(client.listJobs()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ApiRequestError &&
          error.status === status &&
          error.error.code === "sample_unavailable",
      );
    }
  });

  it("handles blocked actions, lookup and exports defensively", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const blockedCalls = [
      () => client.createJob({ vod: "9000" }),
      () => client.reanalyzeJob("job_a"),
      () => client.deleteJob("job_a"),
      () => client.getChannelVods("someone"),
      () => client.createHighlights({ job_id: "job_a" }),
      () => client.getArchiveStatus("job_a", "clips"),
      () => client.startToolSetup(),
      () => client.updateSettings({ output_folder: "C:/clips" }),
      () => client.saveTwitchKeys({ client_id: "a", client_secret: "b" }),
      () => client.updateAiHelper({ enabled: false, provider: "deepseek" }),
      () => client.checkAiKey({ provider: "deepseek" }),
      () => client.uploadVideo(new File(["a"], "vod.mp4")),
    ];
    for (const call of blockedCalls) {
      await expect(call()).rejects.toMatchObject({
        status: 403,
        error: { code: "sample_mode" },
      });
    }

    const found = await client.lookupVod("  9000  ");
    expect(found.existing_job_id).toBe("job_a");
    expect(found.duration_s).toBe(3600);
    closeSampleNote();
    await expect(client.lookupVod("nope")).rejects.toMatchObject({
      status: 403,
      error: { code: "sample_mode" },
    });

    expect(await client.getJobStatuses(["job_a", "missing", "job_a"])).toEqual([
      expect.objectContaining({ job_id: "job_a" }),
    ]);
    expect((await client.getExport("exp_job_a")).state).toBe("done");
    expect((await client.getExport("exp_job_a-edit-7")).export_id).toBe(
      "exp_job_a-edit-7",
    );
    await expect(client.getExport("missing")).rejects.toMatchObject({
      status: 404,
      error: { code: "export_not_found" },
    });
    await expect(client.getHighlights("hl_1")).rejects.toMatchObject({
      status: 404,
      error: { code: "highlights_not_found" },
    });
    await expect(client.getJob("missing")).rejects.toMatchObject({
      status: 404,
      error: { code: "job_not_found" },
    });
    expect((await client.getClipCaptions("job_a", "c001")).status).toBe("none");
  });

  it("matches exports only for untouched requests and handles timing edges", () => {
    expect(matchesSampleExport(request(), SAVED)).toBe(true);
    expect(matchesSampleExport(request({ caption_options: {} }), SAVED)).toBe(
      true,
    );
    expect(matchesSampleExport(request({ start_s: 100.049 }), SAVED)).toBe(
      true,
    );
    expect(matchesSampleExport(request({ start_s: 100.05 }), SAVED)).toBe(true);
    expect(matchesSampleExport(request({ start_s: 100.06 }), SAVED)).toBe(
      false,
    );
    expect(
      matchesSampleExport(
        request({
          captions: false,
          caption_style: "bold",
          caption_options: { placement: "top" },
        }),
        { ...SAVED, captions: false },
      ),
    ).toBe(true);
    expect(
      matchesSampleExport(
        request({ facecam_crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }),
        SAVED,
      ),
    ).toBe(false);
    expect(
      matchesSampleExport(
        request({ crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }),
        SAVED,
      ),
    ).toBe(false);
    expect(matchesSampleExport(request({ job_id: "job_b" }), SAVED)).toBe(
      false,
    );
  });

  it("handles curation with no candidates and v1/v2 hidden reasons", async () => {
    const empty = sampleJob({
      result: {
        ...sampleJob().result,
        candidates: [],
      },
      candidates: {},
    });
    const v1: SampleIndex = {
      format: 1,
      generated_at: T,
      jobs: [summary("job_a", { candidate_count: null })],
      dropped: [
        { job_id: "job_a", candidate_id: "c1", reason: "captions" },
        { job_id: "job_a", candidate_id: "c2", reason: "language" },
        { job_id: "job_a", candidate_id: "c3", reason: "captions_unverified" },
        { job_id: "job_b", candidate_id: "c4", reason: "language" },
      ],
    };
    const fetchImpl = fakeFetch(v1, empty);
    const { resolveTourCandidate, curationForJob, loadSampleCuration } =
      await import("@/lib/api/sample");
    expect(
      resolveTourCandidate({
        ...empty,
        curation: {
          top: 0,
          hidden: 0,
          hidden_for_language: 0,
          tour_candidate_id: "missing",
        },
      }),
    ).toEqual({ candidateId: null, rank: null });
    const c = curationForJob(v1, "job_a", empty);
    expect(c).toMatchObject({
      top: 3,
      hidden: 3,
      hidden_for_language: 2,
      hidden_unverified_captions: 1,
    });
    expect(sampleSetCuration(v1)).toEqual({
      totalHidden: 3,
      totalHiddenForLanguage: 2,
    });
    const loaded = await loadSampleCuration("job_a", { fetchImpl });
    expect(loaded.tourCandidateId).toBeNull();
    expect(loaded.totalHidden).toBe(3);
  });
});
