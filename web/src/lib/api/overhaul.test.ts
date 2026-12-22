// The UI overhaul's API additions (#259) in the HTTP client and the in-browser mock.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import { createHttpClient } from "@/lib/api/http";
import {
  BUILTIN_PROFILES,
  createMockClient,
  DEFAULT_JOB_OPTIONS,
  filmstripFrameTimes,
  jobAt,
  MOCK_FACECAM,
  MOCK_RENDER_STEP_MS,
  MOCK_SCREENSHARE_FALLBACK_NOTE,
  MOCK_STEP_MS,
  mockThumbnailUrl,
  queuePositions,
  resetMockStore,
  schedule,
  servedTimelineSpan,
  timelineStepS,
} from "@/lib/api/mock";
import type { ApiClient } from "@/lib/api/client";
import type { ApiError, ProfileSettings } from "@/lib/api/types";

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The failed call's HTTP status and contract error (§ 8). */
async function apiError(
  promise: Promise<unknown>,
): Promise<ApiError & { status: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiRequestError) {
      return { status: error.status, ...error.error };
    }
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe("HTTP client additions", () => {
  it("looks up a VOD, framing and the clip timeline with encoded parameters", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);

    await client.lookupVod("https://www.twitch.tv/videos/9000000001?t=1h");
    await client.getFraming("job 1", "c/1");
    await client.getFraming("job 1", "c/1", { start_s: 10.5, end_s: 30 });
    await client.getClipTimeline("job_1", "c001");
    await client.getClipTimeline("job_1", "c001", { start_s: 10.5, end_s: 70 });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:8000/api/v1/vods/lookup?vod=https%3A%2F%2Fwww.twitch.tv%2Fvideos%2F9000000001%3Ft%3D1h",
      "http://127.0.0.1:8000/api/v1/jobs/job%201/candidates/c%2F1/framing",
      "http://127.0.0.1:8000/api/v1/jobs/job%201/candidates/c%2F1/framing?start_s=10.5&end_s=30",
      "http://127.0.0.1:8000/api/v1/jobs/job_1/candidates/c001/timeline",
      "http://127.0.0.1:8000/api/v1/jobs/job_1/candidates/c001/timeline?start_s=10.5&end_s=70",
    ]);
  });

  it("reads profiles with GET and replaces them with PUT /profiles", async () => {
    const settings: ProfileSettings = {
      profiles: [...BUILTIN_PROFILES],
      default_profile_id: "clips",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(settings));
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);

    await expect(client.getProfiles()).resolves.toEqual(settings);
    await expect(client.updateProfiles(settings)).resolves.toEqual(settings);

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("http://127.0.0.1:8000/api/v1/profiles");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(init?.body as string)).toEqual(settings);
    expect(new Headers(init?.headers).get("Content-Type")).toBe(
      "application/json",
    );
  });

  it("sends PUT /profiles with keepalive so a save on page unload isn't cancelled", async () => {
    const settings: ProfileSettings = {
      profiles: [...BUILTIN_PROFILES],
      default_profile_id: "clips",
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(settings));
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);

    await client.getProfiles();
    await client.updateProfiles(settings);

    const [[, getInit], [, putInit]] = fetchMock.mock.calls;
    expect(getInit?.keepalive).toBeUndefined();
    expect(putInit?.method).toBe("PUT");
    expect(putInit?.keepalive).toBe(true);
  });

  it("sends job options and maps the lookup's error envelopes", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ job_id: "job_1" }, 201))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "vod_unavailable",
              message: "This VOD isn't available on Twitch.",
              details: null,
            },
          },
          404,
        ),
      );
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);

    await client.createJob({
      vod: "9000000001",
      range_start_s: 60,
      range_end_s: 600,
      clip_length: "short",
      outputs: { clips: true, highlights: true },
      layout: "fit",
      caption_style: "bold",
      captions: true,
    });
    const error = await apiError(client.lookupVod("9000000004"));

    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({
      vod: "9000000001",
      range_start_s: 60,
      range_end_s: 600,
      clip_length: "short",
      outputs: { clips: true, highlights: true },
      layout: "fit",
      caption_style: "bold",
      captions: true,
    });
    expect(error.status).toBe(404);
    expect(error.code).toBe("vod_unavailable");
  });
});

describe("mock job options, queue positions and estimates", () => {
  let client: ApiClient;
  let now = T0;

  beforeEach(() => {
    resetMockStore();
    now = T0;
    client = createMockClient(() => now);
  });

  it("echoes default options on a plain job and the asked-for ones otherwise", async () => {
    const plain = await client.createJob({ vod: "9000000001" });
    const custom = await client.createJob({
      vod: "9000000002",
      range_start_s: 0,
      range_end_s: 300,
      clip_length: "medium",
      outputs: { highlights: true },
      layout: "screenshare",
      caption_style: "karaoke",
      captions: false,
    });

    expect(plain.job.options).toEqual(DEFAULT_JOB_OPTIONS);
    expect(custom.job.options).toEqual({
      range_start_s: null,
      range_end_s: 300,
      clip_length: "medium",
      clip_count: null,
      outputs: { clips: true, highlights: true },
      layout: "screenshare",
      caption_style: "karaoke",
      captions: false,
    });
    const listed = await client.listJobs();
    expect(
      listed.items.find((i) => i.job_id === custom.job.job_id)?.options,
    ).toEqual(custom.job.options);
  });

  it("reuses a job for another clip count and keeps the latest choice; validates it", async () => {
    const now = T0;
    const client = createMockClient(() => now);
    const first = await client.createJob({ vod: "9000000001", clip_count: 2 });
    expect(first.job.options?.clip_count).toBe(2);
    const same = await client.createJob({ vod: "9000000001", clip_count: 5 });
    expect(same.created).toBe(false);
    expect(same.job.job_id).toBe(first.job.job_id);
    expect(same.job.options?.clip_count).toBe(5);
    const unpicked = await client.createJob({ vod: "9000000001" });
    expect(unpicked.created).toBe(false);
    expect(unpicked.job.options?.clip_count).toBe(5);
    const auto = await client.createJob({
      vod: "9000000001",
      clip_count: null,
    });
    expect(auto.created).toBe(false);
    expect(auto.job.options?.clip_count).toBeNull();
    for (const bad of [0, 21, 2.5, "3"]) {
      await expect(
        client.createJob({
          vod: "9000000001",
          clip_count: bad as number,
        }),
      ).rejects.toMatchObject({
        status: 422,
        error: { code: "invalid_request", details: { fields: ["clip_count"] } },
      });
    }
  });

  it("rejects short or backwards ranges and unknown option values", async () => {
    for (const [start, end] of [
      [-1, null],
      [100, 90],
      [100, 150],
      [null, 59],
    ] as const) {
      const error = await apiError(
        client.createJob({
          vod: "9000000001",
          range_start_s: start,
          range_end_s: end,
        }),
      );
      expect(error.code).toBe("invalid_range");
      expect(error.details).toEqual({ min_range_s: 60 });
    }
    const bad = await apiError(
      client.createJob({
        vod: "9000000001",
        caption_style: "comic" as "bold",
      }),
    );
    expect(bad.code).toBe("invalid_request");
    expect(bad.details).toEqual({ fields: ["caption_style"] });
  });

  it("reuses a job only for the same range and clip length", async () => {
    const first = await client.createJob({ vod: "9000000001" });
    const sameAnalysis = await client.createJob({
      vod: "9000000001",
      outputs: { highlights: true },
      layout: "fit",
    });
    const ranged = await client.createJob({
      vod: "9000000001",
      range_end_s: 200,
    });

    // The same analysis; its outputs gain the highlights video asked for now (#259).
    expect(sameAnalysis.created).toBe(false);
    expect(sameAnalysis.job.job_id).toBe(first.job.job_id);
    expect(sameAnalysis.job.options).toEqual({
      ...DEFAULT_JOB_OPTIONS,
      outputs: { clips: true, highlights: true },
    });
    expect((await client.getJob(first.job.job_id)).options?.outputs).toEqual({
      clips: true,
      highlights: true,
    });
    expect(ranged.created).toBe(true);
    const again = await client.reanalyzeJob(ranged.job.job_id);
    expect(again.job.options).toEqual(ranged.job.options);
  });

  it("numbers queued jobs in the order they will start", async () => {
    const a = await client.createJob({ vod: "9000000001" });
    now += 10;
    const b = await client.createJob({ vod: "9000000002" });
    now += 10;
    const c = await client.createJob({ vod: "9000000003" });

    expect([a, b, c].map(({ job }) => job.queue_position)).toEqual([1, 2, 3]);
    now = T0 + 2 * MOCK_STEP_MS; // a runs, b and c wait
    const running = await client.getJob(a.job.job_id);
    expect([running.state, running.queue_position]).toEqual(["running", null]);
    expect((await client.getJob(b.job.job_id)).queue_position).toBe(1);
    const statuses = await client.getJobStatuses([c.job.job_id]);
    expect(statuses[0].queue_position).toBe(2);
  });

  it("raises the estimate and lowers the ETA as the job runs", () => {
    const stored = {
      job_id: "job_x",
      video_id: "9000000001",
      video_path: null,
      created_ms: T0,
    };
    const start = T0 + MOCK_STEP_MS;
    const at = (steps: number) =>
      jobAt(stored, start + steps * MOCK_STEP_MS).progress;

    expect(at(0)).toMatchObject({ overall_fraction: 0, eta_s: 18 });
    expect(at(4.5)).toMatchObject({ overall_fraction: 0.5, eta_s: 9 });
    expect(at(8)).toMatchObject({ overall_fraction: 0.889, eta_s: 2 });
    const queue = queuePositions(
      { job_x: stored },
      schedule({ job_x: stored }),
      T0,
    );
    expect(queue.get("job_x")).toBe(1);
  });

  it("knows a job's VOD, channel login and avatar before it finishes", async () => {
    const created = await client.createJob({ vod: "9000000003" });
    const [summary] = await client.getJobStatuses([created.job.job_id]);

    expect(summary.state).toBe("queued");
    expect(summary.title).toBe("Synthetic stream 3");
    expect(summary.broadcaster_login).toBe("user_001");
    expect(summary.profile_image_url).toMatch(/^data:image\/svg\+xml,/);
    expect(summary.thumbnail_url).toMatch(/^data:image\/svg\+xml,/);
  });
});

describe("mock thumbnails", () => {
  it("draw the title in the top third, clear of the status pill in the middle", () => {
    const url = mockThumbnailUrl("9000000006", "Synthetic stream 6 & co");
    expect(url).toMatch(/^data:image\/svg\+xml,/);
    const svg = decodeURIComponent(url.slice("data:image/svg+xml,".length));
    const attr = (tag: string, name: string) =>
      Number(new RegExp(` ${name}="([0-9.]+)"`).exec(tag)?.[1]);
    const [, textTag, title] = /(<text [^>]*>)([^<]*)<\/text>/.exec(svg) ?? [];
    expect(title).toBe("Synthetic stream 6 &amp; co");
    const baseline = attr(textTag, "y");
    const height = attr(/<svg [^>]*>/.exec(svg)?.[0] ?? "", "height");
    expect(baseline).toBeGreaterThan(attr(textTag, "font-size"));
    expect(baseline).toBeLessThanOrEqual(height / 3);
    const facecamTop = Math.min(
      ...[...svg.matchAll(/<rect [^>]*>/g)]
        .map(([tag]) => attr(tag, "y"))
        .filter((y) => !Number.isNaN(y)),
    );
    expect(baseline).toBeLessThan(facecamTop);
  });
});

describe("mock VOD lookup", () => {
  let client: ApiClient;
  let now = T0;

  beforeEach(() => {
    resetMockStore();
    now = T0;
    client = createMockClient(() => now);
  });

  it("looks up any valid VOD and points at its finished analysis", async () => {
    const info = await client.lookupVod("twitch.tv/videos/9000000002");
    expect(info).toMatchObject({
      video_id: "9000000002",
      title: "Synthetic stream 2",
      broadcaster_login: "user_001",
      duration_s: 360,
      existing_job_id: null,
    });

    const { job } = await client.createJob({ vod: "9000000002" });
    now += 60_000;
    expect((await client.lookupVod("9000000002")).existing_job_id).toBe(
      job.job_id,
    );
    expect((await client.lookupVod("9000000777")).title).toBe(
      "Synthetic stream 1",
    );
  });

  it("serves the lookup error scenarios", async () => {
    const cases: Array<[string, number, string]> = [
      ["twitch.tv/user_001", 422, "invalid_vod_link"],
      ["9000000004", 404, "vod_unavailable"],
      ["9000000090", 503, "twitch_credentials_missing"],
      ["9000000091", 502, "upstream_unavailable"],
      ["9000000092", 422, "vod_unsupported"],
    ];
    for (const [vod, status, code] of cases) {
      const error = await apiError(client.lookupVod(vod));
      expect([error.status, error.code]).toEqual([status, code]);
    }
  });
});

describe("mock exports, highlights and health", () => {
  let client: ApiClient;
  let now = T0;

  beforeEach(async () => {
    resetMockStore();
    now = T0;
    client = createMockClient(() => now);
  });

  async function doneJob(vod = "9000000001") {
    const { job } = await client.createJob({ vod });
    now += 60_000;
    return job.job_id;
  }

  const crop = { x: 0.3, y: 0, w: 0.3164, h: 1 };

  it("lists every caption style and the extra layouts", async () => {
    const jobId = await doneJob();
    const health = await client.getHealth();
    const media = await client.getCandidateMedia(jobId, "c001");

    expect(health.schema_version).toBe("1.2");
    expect(health.caption_styles).toEqual([
      "classic",
      "bold",
      "karaoke",
      "boxed",
      "minimal",
    ]);
    expect(media.export.layouts).toEqual([
      "center_crop",
      "stacked",
      "fit",
      "screenshare",
    ]);
  });

  it("echoes crops and caption styles and reuses only identical requests", async () => {
    const jobId = await doneJob();
    const body = {
      job_id: jobId,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "stacked" as const,
      captions: true,
    };

    const plain = await client.createExport(body);
    const cropped = await client.createExport({
      ...body,
      crop,
      facecam_crop: MOCK_FACECAM,
      caption_style: "boxed",
    });
    const again = await client.createExport({
      ...body,
      crop: { ...crop },
      facecam_crop: { ...MOCK_FACECAM },
      caption_style: "boxed",
    });

    expect(plain.export.crop).toBeNull();
    expect(cropped.created).toBe(true);
    expect(cropped.export).toMatchObject({
      crop,
      facecam_crop: MOCK_FACECAM,
      caption_style: "boxed",
    });
    expect(again).toMatchObject({
      created: false,
      export: { export_id: cropped.export.export_id },
    });
  });

  it("rejects crops outside the frame and facecams without a facecam pane", async () => {
    const jobId = await doneJob();
    const body = {
      job_id: jobId,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop" as const,
      captions: false,
    };

    const outside = await apiError(
      client.createExport({ ...body, crop: { x: 0.9, y: 0, w: 0.2, h: 1 } }),
    );
    const facecam = await apiError(
      client.createExport({ ...body, facecam_crop: MOCK_FACECAM }),
    );

    expect([outside.code, outside.details]).toEqual([
      "invalid_request",
      { fields: ["crop"] },
    ]);
    expect(facecam.details).toEqual({ fields: ["facecam_crop"] });
    const fit = await apiError(
      client.createExport({ ...body, layout: "fit", crop }),
    );
    expect(fit.details).toEqual({ fields: ["crop"] });
  });

  it("renders fit as asked and screenshare as fit, without a facecam", async () => {
    const jobId = await doneJob();
    const body = {
      job_id: jobId,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      captions: false,
    };
    const { export: fit } = await client.createExport({
      ...body,
      layout: "fit",
    });
    const { export: screenshare } = await client.createExport({
      ...body,
      layout: "screenshare",
    });
    now += 20 * MOCK_RENDER_STEP_MS;

    expect(await client.getExport(fit.export_id)).toMatchObject({
      state: "done",
      layout: "fit",
      effective_layout: null,
      layout_note: null,
    });
    expect(await client.getExport(screenshare.export_id)).toMatchObject({
      state: "done",
      layout: "screenshare",
      effective_layout: "fit",
      layout_note: MOCK_SCREENSHARE_FALLBACK_NOTE,
    });
  });

  it("renders a sent facecam_crop as asked, without the no-facecam fallback", async () => {
    const jobId = await doneJob();
    const body = {
      job_id: jobId,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      captions: false,
      facecam_crop: MOCK_FACECAM,
    };
    const { export: stacked } = await client.createExport({
      ...body,
      layout: "stacked",
    });
    const { export: screenshare } = await client.createExport({
      ...body,
      layout: "screenshare",
    });
    now += 20 * MOCK_RENDER_STEP_MS;

    for (const created of [stacked, screenshare]) {
      expect(await client.getExport(created.export_id)).toMatchObject({
        state: "done",
        layout: created.layout,
        effective_layout: null,
        layout_note: null,
      });
    }
  });

  it("keeps crops at 4 decimals, so a box moved by a sliver of a pixel is reused", async () => {
    const jobId = await doneJob();
    const body = {
      job_id: jobId,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "screenshare" as const,
      captions: false,
    };

    const first = await client.createExport({
      ...body,
      crop: { x: 0.123449, y: 0.00004, w: 0.5, h: 0.5 },
      facecam_crop: { x: 0.6836501, y: 0, w: 0.3163505, h: 0.5 },
    });
    const nudged = await client.createExport({
      ...body,
      crop: { x: 0.12341, y: 0, w: 0.5000001, h: 0.5 },
      facecam_crop: { x: 0.6836, y: 0, w: 0.3164, h: 0.5 },
    });
    const moved = await client.createExport({
      ...body,
      crop: { x: 0.1236, y: 0, w: 0.5, h: 0.5 },
    });

    // Stored and echoed rounded, and moved back inside the frame if rounding pushed it out.
    expect(first.export.crop).toEqual({ x: 0.1234, y: 0, w: 0.5, h: 0.5 });
    expect(first.export.facecam_crop).toEqual({
      x: 0.6836,
      y: 0,
      w: 0.3164,
      h: 0.5,
    });
    expect(nudged).toMatchObject({
      created: false,
      export: { export_id: first.export.export_id },
    });
    expect(moved.created).toBe(true);
  });

  it("keeps a highlights video's caption style and reuses on it", async () => {
    const jobId = await doneJob();
    const first = await client.createHighlights({
      job_id: jobId,
      captions: true,
      caption_style: "minimal",
    });
    const same = await client.createHighlights({
      job_id: jobId,
      captions: true,
      caption_style: "minimal",
    });
    const other = await client.createHighlights({
      job_id: jobId,
      captions: true,
    });

    expect(first.highlights.caption_style).toBe("minimal");
    expect(same.created).toBe(false);
    expect(other.created).toBe(true);
    expect(other.highlights.caption_style).toBeNull();
  });
});

describe("mock framing and clip timeline", () => {
  let client: ApiClient;
  let now = T0;

  beforeEach(() => {
    resetMockStore();
    now = T0;
    client = createMockClient(() => now);
  });

  async function doneJob(vod = "9000000001", videoPath: string | null = null) {
    const { job } = await client.createJob({ vod, video_path: videoPath });
    now += 60_000;
    return job.job_id;
  }

  it("reports a bottom-left facecam with its face, or nothing without video", async () => {
    const framing = await client.getFraming(await doneJob(), "c001");
    // As the Python mock reports it (contract § 11).
    expect(framing).toEqual({
      status: "ready",
      source_width: 1920,
      source_height: 1080,
      facecam: MOCK_FACECAM,
      facecam_source: "detected",
      face: { x: 0.09, y: 0.67, w: 0.11, h: 0.16 },
      default_layout: "stacked",
      stacked_facecam_fraction: 0.35,
      message: null,
      // On screen throughout c001 (118-148 s), found in the clip (#313).
      parts: [{ start_s: 118, end_s: 148, kind: "facecam" }],
      facecam_remembered: null,
    });

    const none = await client.getFraming(await doneJob("9000000007"), "c001");
    expect(none.status).toBe("unavailable");
    expect(none.facecam).toBeNull();
    expect(none.face).toBeNull();
    const withFile = await client.getFraming(
      await doneJob("9000000007", "D:/vods/9000000007.mp4"),
      "c001",
    );
    expect(withFile.status).toBe("ready");
  });

  it("defaults the timeline to the candidate plus 30 s and builds the filmstrip", async () => {
    const jobId = await doneJob();

    const first = await client.getClipTimeline(jobId, "c001");
    expect([first.start_s, first.end_s, first.step_s]).toEqual([88, 178, 0.1]);
    expect(first.waveform).toHaveLength(900);
    expect(first.chat).toHaveLength(900);
    expect(first.waveform?.every((v) => v >= 0 && v <= 1)).toBe(true);
    expect(first.filmstrip).toMatchObject({
      status: "preparing",
      url: null,
      frame_count: 23,
      tile_width: 160,
      tile_height: 90,
      reason: null,
      message: null,
    });
    expect(first.filmstrip.frame_times_s).toEqual(filmstripFrameTimes(88, 178));

    now += MOCK_RENDER_STEP_MS;
    const later = await client.getClipTimeline(jobId, "c001");
    expect(later.filmstrip.status).toBe("ready");
    expect(later.filmstrip.url).toMatch(/^data:image\/svg\+xml,/);
    expect(later.waveform).toEqual(first.waveform);
  });

  it("checks the span and leaves lanes out that the VOD lacks", async () => {
    const jobId = await doneJob();
    const inside = await client.getClipTimeline(jobId, "c001", {
      start_s: 0,
      end_s: 100,
    });
    expect([inside.start_s, inside.end_s, inside.step_s]).toEqual([
      0, 100, 0.1,
    ]);
    // At most 180 s are served, centred on the clip (118-148 s) where the span allows.
    const wide = await client.getClipTimeline(jobId, "c001", {
      start_s: 0,
      end_s: 360,
    });
    expect([wide.start_s, wide.end_s, wide.step_s]).toEqual([43, 223, 0.25]);
    expect(wide.waveform).toHaveLength(720);
    expect(wide.filmstrip.frame_times_s).toEqual(filmstripFrameTimes(43, 223));
    const away = await client.getClipTimeline(jobId, "c001", {
      start_s: 160,
      end_s: 360,
    });
    expect([away.start_s, away.end_s]).toEqual([160, 340]);

    for (const params of [
      { start_s: 200, end_s: 100 },
      { start_s: 0, end_s: 361 },
      { start_s: -1 },
    ]) {
      const error = await apiError(
        client.getClipTimeline(jobId, "c001", params),
      );
      expect(error.code).toBe("invalid_timeline_bounds");
    }

    const noChat = await client.getClipTimeline(
      await doneJob("9000000003"),
      "c001",
    );
    expect(noChat.chat).toBeNull();
    const noVideo = await client.getClipTimeline(
      await doneJob("9000000007"),
      "c001",
    );
    expect(noVideo.filmstrip).toMatchObject({
      status: "unavailable",
      reason: "source_unavailable",
    });
    expect(noVideo.filmstrip.message).toMatch(/^Preview isn't available/);
    expect(timelineStepS(250)).toBe(0.25);
  });

  it("cuts the served span to the export bounds and to 180 s around the clip", () => {
    const clip = { start_s: 118, end_s: 148 };
    expect(servedTimelineSpan(88, 178, clip, null)).toEqual([88, 178]);
    expect(servedTimelineSpan(0, 360, clip, null)).toEqual([43, 223]);
    expect(servedTimelineSpan(0, 360, clip, [88, 178])).toEqual([88, 178]);
    expect(servedTimelineSpan(100, 400, clip, [0, 360])).toEqual([100, 280]);
    expect(
      servedTimelineSpan(0, 360, { start_s: 330, end_s: 350 }, null),
    ).toEqual([180, 360]);
    expect(servedTimelineSpan(0, 80, clip, [88, 178])).toBeNull();
  });

  it("checks the job and the candidate first", async () => {
    const jobId = await doneJob();
    expect((await apiError(client.getFraming(jobId, "c999"))).code).toBe(
      "candidate_not_found",
    );
    const { job } = await client.createJob({ vod: "9000000002" });
    expect(
      (await apiError(client.getClipTimeline(job.job_id, "c001"))).code,
    ).toBe("job_not_done");
  });
});

describe("mock profiles", () => {
  let client: ApiClient;

  beforeEach(() => {
    resetMockStore();
    client = createMockClient(() => T0);
  });

  it("starts with the three built-ins and saves a replaced list", async () => {
    const settings = await client.getProfiles();
    expect(settings.default_profile_id).toBe("clips");
    expect(settings.profiles.map((p) => p.profile_id)).toEqual([
      "clips",
      "clips_highlights",
      "highlights",
    ]);

    const saved = await client.updateProfiles({
      profiles: [
        { ...settings.profiles[0], name: "  Shorts  " },
        ...settings.profiles.slice(1),
        {
          profile_id: "prf_mine",
          name: "Mine",
          builtin: false,
          outputs: { clips: true, highlights: false },
          layout: "fit",
          caption_style: "bold",
          captions: true,
          clip_length: "long",
        },
      ],
      default_profile_id: "prf_mine",
    });

    expect(saved.profiles[0].name).toBe("Shorts");
    expect(await client.getProfiles()).toEqual(saved);
  });

  it("enforces the server's profile rules", async () => {
    const { profiles } = await client.getProfiles();
    const cases: Array<[ProfileSettings, string]> = [
      [
        { profiles: [...profiles, profiles[0]], default_profile_id: "clips" },
        "duplicate_profile_id",
      ],
      [
        { profiles: profiles.slice(1), default_profile_id: "highlights" },
        "builtin_profile_missing",
      ],
      [
        {
          profiles: [{ ...profiles[0], builtin: false }, ...profiles.slice(1)],
          default_profile_id: "clips",
        },
        "builtin_mismatch",
      ],
      [{ profiles, default_profile_id: "nope" }, "unknown_default_profile"],
    ];
    for (const [body, reason] of cases) {
      const error = await apiError(client.updateProfiles(body));
      expect([error.code, error.details]).toEqual([
        "invalid_profiles",
        { reason },
      ]);
    }
    const blank = await apiError(
      client.updateProfiles({
        profiles: [{ ...profiles[0], name: " " }, ...profiles.slice(1)],
        default_profile_id: "clips",
      }),
    );
    expect(blank.code).toBe("invalid_request");
  });
});

describe("review follow-ups in the mock", () => {
  let client: ApiClient;
  let now = T0;

  beforeEach(() => {
    resetMockStore();
    now = T0;
    client = createMockClient(() => now);
  });

  it("lists its layouts and rejects others on jobs and profiles", async () => {
    const health = await client.getHealth();
    expect(health.layouts).toEqual([
      "center_crop",
      "stacked",
      "fit",
      "screenshare",
    ]);
    const job = await apiError(
      client.createJob({ vod: "9000000001", layout: "configured_region" }),
    );
    expect(job.details).toEqual({ fields: ["layout"] });
    const { profiles } = await client.getProfiles();
    const profile = await apiError(
      client.updateProfiles({
        profiles: [
          { ...profiles[0], layout: "upside_down" },
          ...profiles.slice(1),
        ],
        default_profile_id: "clips",
      }),
    );
    expect(profile.details).toEqual({ fields: ["profiles.0.layout"] });
  });

  it("rounds ranges to milliseconds so equal ranges reuse a job", async () => {
    const first = await client.createJob({
      vod: "9000000001",
      range_end_s: 300,
    });
    const again = await client.createJob({
      vod: "9000000001",
      range_end_s: 300.0000001,
    });
    expect(again.created).toBe(false);
    expect(again.job.job_id).toBe(first.job.job_id);
    expect(again.job.options?.range_end_s).toBe(300);
  });

  it("fails a job whose range leaves under a minute of the VOD", async () => {
    const { job } = await client.createJob({
      vod: "9000000003",
      range_start_s: 250,
    });
    now += 60_000;
    const failed = await client.getJob(job.job_id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe("invalid_range");
    expect(failed.progress?.stage).toBe("resolving_vod");
  });

  it("ignores the caption style for reuse when captions are off", async () => {
    const { job } = await client.createJob({ vod: "9000000001" });
    now += 60_000;
    const body = {
      job_id: job.job_id,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop" as const,
      captions: false,
    };
    const plain = await client.createExport(body);
    const styled = await client.createExport({
      ...body,
      caption_style: "bold",
    });
    expect(styled.created).toBe(false);
    expect(styled.export.export_id).toBe(plain.export.export_id);
    // A reused render returns the style it was made with, not the request's (§ 6.6).
    expect(styled.export.caption_style).toBeNull();
    const captioned = await client.createExport({
      ...body,
      captions: true,
      caption_style: "bold",
    });
    const boxed = await client.createExport({
      ...body,
      captions: true,
      caption_style: "boxed",
    });
    expect([captioned.created, boxed.created]).toEqual([true, true]);
  });

  it("reuses a classic render for a request without a caption style", async () => {
    const { job } = await client.createJob({ vod: "9000000001" });
    now += 60_000;
    const body = {
      job_id: job.job_id,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop" as const,
      captions: true,
    };
    const unstyled = await client.createExport(body);
    const classic = await client.createExport({
      ...body,
      caption_style: "classic",
    });
    const reel = await client.createHighlights({
      job_id: job.job_id,
      captions: true,
    });
    const classicReel = await client.createHighlights({
      job_id: job.job_id,
      captions: true,
      caption_style: "classic",
    });

    expect(classic.created).toBe(false);
    expect(classic.export.export_id).toBe(unstyled.export.export_id);
    expect(classicReel.created).toBe(false);
    expect(classicReel.highlights.highlights_id).toBe(
      reel.highlights.highlights_id,
    );
    // The reused renders keep the style they were made with (§ 6.6).
    expect(classic.export.caption_style).toBeNull();
    expect(classicReel.highlights.caption_style).toBeNull();
  });

  it("reports a VOD that is still live and the jobs channel tiles are waiting on", async () => {
    const live = await apiError(client.lookupVod("9000000093"));
    expect([live.status, live.code, live.details]).toEqual([
      422,
      "vod_unsupported",
      { reason: "live" },
    ]);

    const { job } = await client.createJob({ vod: "9000000001" });
    const listing = await client.getChannelVods("user_001");
    const byId = new Map(listing.vods.map((vod) => [vod.video_id, vod]));
    expect(byId.get("9000000001")?.active_job_id).toBe(job.job_id);
    expect(byId.get("9000000003")?.active_job_id).toBeNull();
    now += 60_000;
    const later = await client.getChannelVods("user_001");
    expect(later.vods.find((v) => v.video_id === "9000000001")).toMatchObject({
      active_job_id: null,
      last_job_id: job.job_id,
    });
  });

  it("trims profile names before the 40-character limit and rejects bad bounds", async () => {
    const { profiles } = await client.getProfiles();
    const saved = await client.updateProfiles({
      profiles: [
        { ...profiles[0], name: `   ${"x".repeat(40)}   ` },
        ...profiles.slice(1),
      ],
      default_profile_id: "clips",
    });
    expect(saved.profiles[0].name).toBe("x".repeat(40));

    const { job } = await client.createJob({ vod: "9000000001" });
    now += 60_000;
    const nan = await apiError(
      client.getClipTimeline(job.job_id, "c001", { start_s: Number.NaN }),
    );
    expect(nan.code).toBe("invalid_request");
  });
});
