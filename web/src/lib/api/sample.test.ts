// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  apiMode,
  createApiClient,
  isMockMode,
  isSampleMode,
  resolveApiOrigin,
} from "@/lib/api/client";
import { ApiRequestError } from "@/lib/api/errors";
import {
  createSampleClient,
  loadSampleCuration,
  matchesSampleExport,
  resetSampleMetaCache,
  SAMPLE_RENDER_MS,
  sampleUrl,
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
import { clipPoster } from "@/lib/clip-poster";
import {
  blockInSample,
  closeSampleNote,
  isSampleBlocked,
  sampleNote,
  SAMPLE_BLOCKED_CODE,
} from "@/lib/sample-mode";

const T = "2026-12-04T00:00:00Z";

function summary(jobId: string, title: string): JobSummary {
  return {
    job_id: jobId,
    video_id: `9${jobId.length}000`,
    video_path: null,
    state: "done",
    progress: null,
    title,
    broadcaster_id: "1",
    broadcaster_display_name: "Synthetic",
    duration_s: 3600,
    thumbnail_url: `media/${jobId}/thumbnail.jpg`,
    candidate_count: 1,
    result_available: true,
    export_count: 1,
    missing_export_count: 0,
    highlights_count: 0,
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
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: T,
    started_at: T,
    updated_at: T,
    finished_at: T,
    broadcaster_login: "synthetic",
    profile_image_url: null,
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

const JOB_A: SampleJob = {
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
    candidates: [],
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
};

const INDEX: SampleIndex = {
  format: 1,
  generated_at: T,
  jobs: [summary("job_a", "Stream A"), summary("job_bb", "Another stream")],
};

function fakeFetch(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/sample/index.json") return Response.json(INDEX);
    if (url === "/sample/jobs/job_a.json") return Response.json(JOB_A);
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
  resetSampleMetaCache();
  window.localStorage.clear();
});

describe("API modes", () => {
  it("turns on sample mode with NEXT_PUBLIC_API_MODE=sample, with no server", () => {
    const sample = { origin: "http://127.0.0.1:8000", mode: "sample" };
    expect(apiMode(sample)).toBe("sample");
    expect(isSampleMode(sample)).toBe(true);
    // The browser answers: no origin, and the mock-mode checks hold (no preflight, no folder).
    expect(resolveApiOrigin(sample)).toBeNull();
    expect(isMockMode(sample)).toBe(true);
    expect(apiMode({ origin: "", mode: "" })).toBe("mock");
    expect(isSampleMode({ origin: "", mode: "mock" })).toBe(false);
    expect(apiMode({ origin: "http://x", mode: "" })).toBe("http");
    expect(createApiClient(sample).resolveUrl("/sample/a.mp4")).toBe(
      "/sample/a.mp4",
    );
  });
});

describe("the sample client", () => {
  it("lists the jobs with their media under the sample's folder", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const list = await client.listJobs();
    expect(list.items.map((j) => j.job_id)).toEqual(["job_a", "job_bb"]);
    expect(list.items[0].thumbnail_url).toBe(
      "/sample/media/job_a/thumbnail.jpg",
    );
    expect(list.items[0].exports[0].download_url).toBe(
      "/sample/media/job_a/c001.mp4",
    );
    expect(list.has_more).toBe(false);

    const searched = await client.listJobs({ q: "another" });
    expect(searched.items.map((j) => j.job_id)).toEqual(["job_bb"]);
    expect((await client.listJobs({ state: "running" })).total).toBe(0);

    const first = await client.listJobs({ limit: 1 });
    expect(first.has_more).toBe(true);
    const second = await client.listJobs({
      limit: 1,
      before: first.next_cursor!,
    });
    expect(second.items.map((j) => j.job_id)).toEqual(["job_bb"]);
    expect(second.next_cursor).toBeNull();

    // The channel filter and channel list (#283).
    expect((await client.listJobs({ channel: "SYNTHETIC" })).total).toBe(2);
    expect((await client.listJobs({ channel: "other" })).total).toBe(0);
    const channels = await client.listJobChannels({ jobs_per_channel: 1 });
    expect(
      channels.items.map((item) => [
        item.channel,
        item.vod_count,
        item.jobs.map((j) => j.job_id),
      ]),
    ).toEqual([["synthetic", 2, ["job_a"]]]);
    expect(channels.items[0].jobs[0].thumbnail_url).toBe(
      "/sample/media/job_a/thumbnail.jpg",
    );
  });

  it("reads a job, its result and a clip's media", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    expect((await client.getJob("job_a")).state).toBe("done");
    expect((await client.getResult("job_a")).vod.title).toBe("Stream A");
    const media = await client.getCandidateMedia("job_a", "c001");
    expect(media.preview.url).toBe("/sample/media/job_a/c001-source.mp4");
    const timeline = await client.getClipTimeline("job_a", "c001");
    expect(timeline.filmstrip.url).toBe(
      "/sample/media/job_a/c001-filmstrip.jpg",
    );
    await expect(client.getJob("job_zzz")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiRequestError && error.status === 404,
    );
    await expect(client.getFraming("job_a", "c999")).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiRequestError &&
        error.error.code === "candidate_not_found",
    );
  });

  it("uses a set's poster images for its clips", async () => {
    const withPoster: SampleJob = {
      ...JOB_A,
      candidates: {
        c001: {
          ...JOB_A.candidates.c001,
          poster_url: "media/job_a/c001-poster.jpg",
        },
      },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/sample/index.json"
        ? Response.json(INDEX)
        : Response.json(withPoster),
    ) as unknown as typeof fetch;
    const client = createSampleClient({ fetchImpl });
    await client.getJob("job_a");
    expect(await clipPoster("/sample/media/job_a/c001.mp4")).toBe(
      "/sample/media/job_a/c001-poster.jpg",
    );
  });

  it("answers captions without words as none, so the editor shows its sample line", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    expect((await client.getClipCaptions("job_a", "c001")).status).toBe("none");
  });

  it("returns a clip's own render, and pretends to render an edited one", async () => {
    let clock = 1_000_000;
    const client = createSampleClient({
      fetchImpl: fakeFetch(),
      now: () => clock,
    });
    const same = await client.createExport(request());
    expect(same.created).toBe(false);
    expect(same.export.download_url).toBe("/sample/media/job_a/c001.mp4");
    expect((await client.getExport("exp_job_a")).state).toBe("done");
    expect(sampleNote()).toBeNull();

    // An edit "renders" for a couple of seconds, with progress, then is the clip as made.
    const edited = await client.createExport(
      request({ caption_options: { text_color: "#FFD400" } }),
    );
    expect(edited.created).toBe(true);
    expect(edited.export.state).toBe("running");
    expect(edited.export.download_url).toBeNull();
    const id = edited.export.export_id;
    clock += SAMPLE_RENDER_MS / 2;
    const half = await client.getExport(id);
    expect(half.state).toBe("running");
    expect(half.progress?.overall_fraction).toBeCloseTo(0.5);
    clock += SAMPLE_RENDER_MS;
    const done = await client.getExport(id);
    expect(done.state).toBe("done");
    expect(done.export_id).toBe(id);
    expect(done.download_url).toBe("/sample/media/job_a/c001.mp4");
    expect(sampleNote()).toBeNull();

    // Remembered from an earlier visit (a new client): still the clip as made.
    const later = createSampleClient({ fetchImpl: fakeFetch() });
    expect((await later.getExport(id)).download_url).toBe(
      "/sample/media/job_a/c001.mp4",
    );

    // A clip the set has no render for still needs the app.
    await expect(
      client.createExport(request({ candidate_id: "c999" })),
    ).rejects.toSatisfy(isSampleBlocked);
    expect(sampleNote()).toBe("export");
  });

  it("renders an unchanged export too while the tour's Export step asks it to", async () => {
    let clock = 1_000_000;
    const client = createSampleClient({
      fetchImpl: fakeFetch(),
      now: () => clock,
    });
    setSampleRendersUnchanged(true);
    try {
      const shown = await client.createExport(request());
      expect(shown.created).toBe(true);
      expect(shown.export.state).toBe("running");
      expect(shown.export.download_url).toBeNull();
      clock += SAMPLE_RENDER_MS / 2;
      expect((await client.getExport(shown.export.export_id)).state).toBe(
        "running",
      );
      clock += SAMPLE_RENDER_MS;
      const done = await client.getExport(shown.export.export_id);
      expect(done.state).toBe("done");
      expect(done.download_url).toBe("/sample/media/job_a/c001.mp4");
    } finally {
      setSampleRendersUnchanged(false);
    }
    // Off the tour, an unchanged export is the clip's own render, at once.
    const same = await client.createExport(request());
    expect(same.created).toBe(false);
    expect(same.export.state).toBe("done");
  });

  it("refuses what needs a server, with the note", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const cases: [() => Promise<unknown>, string][] = [
      () => client.createJob({ vod: "123" }),
      () => client.reanalyzeJob("job_a"),
      () => client.deleteJob("job_a"),
      () => client.getChannelVods("someone"),
      () => client.createHighlights({ job_id: "job_a" }),
      () => client.getArchiveStatus("job_a", "clips"),
      () => client.updateSettings({ output_folder: "C:/clips" }),
      () => client.getStorage(),
      () => client.cleanupStorage({ target: "working" }),
    ].map((call, i) => [
      call,
      [
        "analyze",
        "reanalyze",
        "delete",
        "channels",
        "highlights",
        "download-all",
        "settings",
        "settings",
        "settings",
      ][i],
    ]);
    for (const [call, action] of cases) {
      closeSampleNote();
      await expect(call()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ApiRequestError &&
          error.error.code === SAMPLE_BLOCKED_CODE,
      );
      expect(sampleNote()).toBe(action);
    }
  });

  it("keeps profiles in the browser", async () => {
    const client = createSampleClient({ fetchImpl: fakeFetch() });
    const profiles = await client.getProfiles();
    expect(profiles.default_profile_id).toBe("clips");
    profiles.default_profile_id = "highlights";
    await client.updateProfiles(profiles);
    const again = createSampleClient({ fetchImpl: fakeFetch() });
    expect((await again.getProfiles()).default_profile_id).toBe("highlights");
  });

  it("says plainly when the sample set isn't there", async () => {
    const client = createSampleClient({
      fetchImpl: vi.fn(async () => new Response("", { status: 404 })) as never,
    });
    await expect(client.listJobs()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ApiRequestError &&
        error.error.code === "sample_unavailable",
    );
  });
});

describe("matchesSampleExport", () => {
  it("matches only the untouched automatic render", () => {
    expect(matchesSampleExport(request(), SAVED)).toBe(true);
    expect(matchesSampleExport(request({ caption_style: null }), SAVED)).toBe(
      true,
    );
    expect(matchesSampleExport(request({ start_s: 100.02 }), SAVED)).toBe(true);
    expect(matchesSampleExport(request({ end_s: 125 }), SAVED)).toBe(false);
    expect(matchesSampleExport(request({ layout: "fit" }), SAVED)).toBe(false);
    expect(matchesSampleExport(request({ caption_style: "bold" }), SAVED)).toBe(
      false,
    );
    expect(
      matchesSampleExport(
        request({ crop: { x: 0, y: 0, w: 0.5, h: 1 } }),
        SAVED,
      ),
    ).toBe(false);
    expect(
      matchesSampleExport(
        request({ caption_options: { placement: "top" } }),
        SAVED,
      ),
    ).toBe(false);
    expect(matchesSampleExport(request({ candidate_id: "c002" }), SAVED)).toBe(
      false,
    );
  });
});

describe("sliceTimeline", () => {
  it("cuts the lanes to the span asked for", () => {
    const cut = sliceTimeline(TIMELINE, { start_s: 100, end_s: 110 });
    expect(cut.start_s).toBe(100);
    expect(cut.end_s).toBe(110);
    expect(cut.waveform).toHaveLength(20);
    expect(cut.chat?.[0]).toBe(8);
    // The whole span (or more) is the timeline as stored.
    expect(sliceTimeline(TIMELINE, { start_s: 0, end_s: 999 })).toBe(TIMELINE);
    expect(sliceTimeline(TIMELINE)).toBe(TIMELINE);
  });
});

describe("sampleUrl", () => {
  it("serves relative paths under the sample folder and leaves others", () => {
    expect(sampleUrl("/sample", "media/a.mp4")).toBe("/sample/media/a.mp4");
    expect(sampleUrl("/sample", "/elsewhere.jpg")).toBe("/elsewhere.jpg");
    expect(sampleUrl("/sample", "https://cdn.example/x.jpg")).toBe(
      "https://cdn.example/x.jpg",
    );
    expect(sampleUrl("/sample", null)).toBeNull();
  });
});

describe("blockInSample", () => {
  it("opens the note only in sample mode", () => {
    expect(blockInSample("delete", false)).toBe(false);
    expect(sampleNote()).toBeNull();
    expect(blockInSample("delete", true)).toBe(true);
    expect(sampleNote()).toBe("delete");
    closeSampleNote();
    expect(sampleNote()).toBeNull();
  });

  it("tells the sample client's refusals apart", () => {
    expect(
      isSampleBlocked(
        new ApiRequestError(403, {
          code: SAMPLE_BLOCKED_CODE,
          message: "",
          details: null,
        }),
      ),
    ).toBe(true);
    expect(
      isSampleBlocked(
        new ApiRequestError(404, {
          code: "job_not_found",
          message: "",
          details: null,
        }),
      ),
    ).toBe(false);
    expect(isSampleBlocked(new Error("x"))).toBe(false);
  });
});

describe("sample curation and ranks", () => {
  it("numbers the kept clips 1..N and picks the first clip with speech for the tour", async () => {
    const v1Index: SampleIndex = {
      format: 1,
      generated_at: T,
      jobs: [summary("job_kai", "Kai"), summary("job_case", "Case")],
      dropped: [
        { job_id: "job_kai", candidate_id: "c001", reason: "captions" },
        { job_id: "job_kai", candidate_id: "c003", reason: "captions" },
        { job_id: "job_case", candidate_id: "c008", reason: "captions" },
      ],
    };
    // An older set that kept the original ranks (2 and 4, with 1 and 3 left out).
    const v1Kai: SampleJob = {
      ...JOB_A,
      result: {
        ...JOB_A.result,
        candidates: [
          {
            candidate_id: "c002",
            rank: 2,
            score: 3.1,
            start_s: 100,
            end_s: 130,
            source: "discovered",
            n_viewer_clips: 0,
            top_signals: ["chat_rate"],
            display_score: 73,
          },
          {
            candidate_id: "c004",
            rank: 4,
            score: 2.0,
            start_s: 200,
            end_s: 230,
            source: "discovered",
            n_viewer_clips: 0,
            top_signals: ["chat_rate"],
            display_score: 35,
          },
        ],
      },
      candidates: {
        c002: {
          ...JOB_A.candidates.c001,
          captions: {
            status: "ready",
            export_id: "exp_2",
            start_s: 100,
            end_s: 130,
            lines: [],
          },
        },
        c004: {
          ...JOB_A.candidates.c001,
          captions: {
            status: "ready",
            export_id: "exp_4",
            start_s: 200,
            end_s: 230,
            lines: [0, 1, 2, 3].map((i) => ({
              text: `Line ${i}`,
              start_s: 200 + i,
              end_s: 201 + i,
              words: [],
            })),
          },
        },
      },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/sample/index.json") return Response.json(v1Index);
      if (url === "/sample/jobs/job_kai.json") return Response.json(v1Kai);
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = createSampleClient({ fetchImpl });
    const result = await client.getResult("job_kai");
    expect(
      result.candidates.map((c) => [c.candidate_id, c.rank, c.display_score]),
    ).toEqual([
      ["c002", 1, 73],
      ["c004", 2, 35],
    ]);

    const info = await loadSampleCuration("job_kai", { fetchImpl });
    expect(info.tourCandidateId).toBe("c004");
    expect(info.tourRank).toBe(2);
    expect(info.job?.hidden_for_language).toBe(2);
    expect(info.totalHiddenForLanguage).toBe(3);
  });

  it("excludes unverifiable captions from the hidden-for-language count", async () => {
    const v2Index: SampleIndex = {
      format: 2,
      generated_at: T,
      jobs: [summary("job_a", "Stream A")],
      dropped: [
        { job_id: "job_a", candidate_id: "c001", reason: "language" },
        {
          job_id: "job_a",
          candidate_id: "c002",
          reason: "captions_unverified",
        },
      ],
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/sample/index.json") return Response.json(v2Index);
      if (url === "/sample/jobs/job_a.json") return Response.json(JOB_A);
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const info = await loadSampleCuration("job_a", { fetchImpl });
    expect(info.job?.hidden).toBe(2);
    expect(info.job?.hidden_for_language).toBe(1);
    expect(info.job?.hidden_unverified_captions).toBe(1);
  });
});
