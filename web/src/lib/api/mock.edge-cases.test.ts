// @vitest-environment jsdom

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import {
  createMockClient,
  DEFAULT_JOB_OPTIONS,
  MOCK_RENDER_STEP_MS,
  MOCK_STEP_MS,
  mockAvatarUrl,
  mockLongTitle,
  mockThumbnailUrl,
  resetMockStore,
} from "./mock";

const T0 = Date.UTC(2026, 10, 4, 12, 0, 0, 123);

let now = T0;
let client: ReturnType<typeof createMockClient>;

async function finished(vod = "9000000001", extra = {}) {
  const { job } = await client.createJob({ vod, ...extra });
  now += 30 * MOCK_STEP_MS;
  return job;
}

beforeEach(() => {
  window.localStorage.clear();
  resetMockStore();
  now = T0;
  client = createMockClient(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMockStore();
  window.localStorage.clear();
});

describe("mock store pagination and corruption", () => {
  it("keeps millisecond timestamps in job cursors so pagination never skips jobs", async () => {
    const first = (await client.createJob({ vod: "9000000001" })).job;
    now += 100;
    const second = (await client.createJob({ vod: "9000000002" })).job;
    now += 100;
    const third = (await client.createJob({ vod: "9000000003" })).job;

    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page += 1) {
      const listed = await client.listJobs({
        limit: 1,
        ...(cursor ? { before: cursor } : {}),
      });
      ids.push(...listed.items.map((item) => item.job_id));
      cursor = listed.next_cursor ?? undefined;
      if (!cursor) break;
    }
    expect(ids).toEqual([third.job_id, second.job_id, first.job_id]);
  });

  it("ignores corrupt stored stores and entries instead of crashing", async () => {
    for (const raw of [
      '{"jobs":"x"}',
      '{"jobs":{"a":"bad"}}',
      '{"jobs":{"a":{"job_id":"a"}}}',
      '{"exports":"x"}',
      '{"exports":{"e":"bad"}}',
      '{"highlights":"x"}',
      '{"uploads":"x"}',
      '{"jobs":[]}',
      '{"jobs":null}',
      "[]",
      "null",
      "42",
    ]) {
      resetMockStore();
      window.localStorage.setItem("autoclipper.mock.v1", raw);
      const listed = await client.listJobs();
      expect(listed.items).toEqual([]);
      expect(listed.total).toBe(0);
    }
  });
});

describe("mock highlights, results and deletion", () => {
  it("validates highlights order and count as strict integers", async () => {
    const job = await finished();
    for (const bad of [
      { order: "weird" },
      { count: 1.5 },
      { count: Number.NaN },
      { count: 0 },
      { count: 21 },
    ]) {
      await expect(
        client.createHighlights({ job_id: job.job_id, ...bad } as never),
      ).rejects.toMatchObject({
        status: 422,
        error: { code: "invalid_request" },
      });
    }
  });

  it("validates the highlights body before looking up the job", async () => {
    for (const bad of [
      { order: "weird" },
      { count: 0 },
      { count: 1.5 },
      { count: Number.NaN },
    ]) {
      await expect(
        client.createHighlights({ job_id: "job_missing", ...bad } as never),
      ).rejects.toMatchObject({
        status: 422,
        error: { code: "invalid_request" },
      });
    }
  });

  it("returns fresh result objects from every read", async () => {
    const job = await finished();
    const first = await client.getResult(job.job_id);
    expect(first.candidates.length).toBeGreaterThan(0);
    first.candidates.splice(0, first.candidates.length);
    first.vod.title = "mutated";
    const second = await client.getResult(job.job_id);
    expect(second.candidates.length).toBeGreaterThan(0);
    expect(second.vod.title).not.toBe("mutated");

    const noClips = await finished("9000000002");
    const a = await client.getResult(noClips.job_id);
    a.vod.title = "mutated again";
    const b = await client.getResult(noClips.job_id);
    expect(b.vod.title).not.toBe("mutated again");
  });

  it("reports deleted jobs, renders and in-progress jobs plainly", async () => {
    const failed = (await client.createJob({ vod: "9000000004" })).job;
    now += 3 * MOCK_STEP_MS;
    await expect(client.getJob(failed.job_id)).resolves.toMatchObject({
      state: "failed",
    });
    const deleted = await client.deleteJob(failed.job_id, {
      deleteExports: true,
    });
    expect(deleted.deleted_job_ids).toContain(failed.job_id);
    for (const call of [
      () => client.getJob(failed.job_id),
      () => client.getResult(failed.job_id),
      () => client.deleteJob(failed.job_id),
      () => client.getCandidateMedia(failed.job_id, "c001"),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 404,
        error: { code: "job_not_found" },
      });
    }

    const queued = (await client.createJob({ vod: "9000000001" })).job;
    await expect(client.deleteJob(queued.job_id)).rejects.toMatchObject({
      status: 409,
      error: { code: "job_in_progress" },
    });

    const job = await finished("9000000003");
    const { export: created } = await client.createExport({
      job_id: job.job_id,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop",
      captions: false,
    });
    now += 5 * MOCK_RENDER_STEP_MS;
    expect((await client.getExport(created.export_id)).state).toBe("done");
    await client.deleteJob(job.job_id, { deleteExports: true });
    await expect(client.getExport(created.export_id)).rejects.toMatchObject({
      status: 404,
      error: { code: "export_not_found" },
    });
  });
});

describe("mock request validation", () => {
  it("rejects malformed job options, links and sources like the server", async () => {
    const badJobs: Array<[Record<string, unknown>, string]> = [
      [{ vod: "bad" }, "invalid_vod_link"],
      [{ vod: "9000000001", range_start_s: -1 }, "invalid_range"],
      [
        { vod: "9000000001", range_start_s: 10, range_end_s: 10 },
        "invalid_range",
      ],
      [
        { vod: "9000000001", range_start_s: 0, range_end_s: 30 },
        "invalid_range",
      ],
      [{ vod: "9000000001", range_start_s: Number.NaN }, "invalid_request"],
      [{ vod: "9000000001", clip_length: "huge" }, "invalid_request"],
      [
        { vod: "9000000001", outputs: { clips: true, extra: true } },
        "invalid_request",
      ],
      [{ vod: "9000000001", layout: "hologram" }, "invalid_request"],
      [{ vod: "9000000001", caption_style: "neon" }, "invalid_request"],
      [{ vod: "9000000001", captions: "yes" }, "invalid_request"],
      [
        { vod: "9000000001", caption_options: { text_color: "#fff" } },
        "invalid_request",
      ],
      [
        { vod: "9000000001", video_path: "C:/a.mp4", upload_id: "upl_1" },
        "invalid_request",
      ],
      [
        { vod: "9000000001", video_path: "relative/a.mp4" },
        "invalid_video_path",
      ],
      [{ vod: "9000000001", upload_id: "missing" }, "invalid_video_upload"],
    ];
    for (const [request, code] of badJobs) {
      await expect(client.createJob(request as never)).rejects.toMatchObject({
        status: 422,
        error: { code },
      });
    }

    const zero = await client.createJob({
      vod: "9000000001",
      range_start_s: 0,
    });
    expect(zero.job.options?.range_start_s).toBeNull();

    const pastEnd = (
      await client.createJob({ vod: "9000000001", range_start_s: 320 })
    ).job;
    now += 30 * MOCK_STEP_MS;
    const failed = await client.getJob(pastEnd.job_id);
    expect(failed).toMatchObject({
      state: "failed",
      error: { code: "invalid_range" },
    });
  });

  it("validates exports and uploads with the same rules", async () => {
    const job = await finished();
    const base = {
      job_id: job.job_id,
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop",
      captions: false,
    };
    for (const bad of [
      { ...base, layout: "hologram" },
      { ...base, start_s: Number.NaN },
      { ...base, start_s: 148, end_s: 118 },
      { ...base, start_s: 118, end_s: 118.2 },
      { ...base, start_s: 0, end_s: 100 },
      { ...base, crop: { x: -1, y: 0, w: 0.5, h: 0.5 } },
      { ...base, layout: "fit", crop: { x: 0, y: 0, w: 0.5, h: 0.5 } },
      {
        ...base,
        facecam_crop: { x: 0, y: 0, w: 0.5, h: 0.5 },
      },
      { ...base, caption_style: "neon" },
      { ...base, caption_options: { placement: "left" } },
    ]) {
      await expect(client.createExport(bad as never)).rejects.toMatchObject({
        status: 422,
      });
    }

    const uploadClient = createMockClient(() => now, 0);
    const file = new File(["0123456789ab"], "vod.mp4", {
      type: "video/mp4",
    });
    const fractions: number[] = [];
    const upload = await uploadClient.uploadVideo(file, {
      onProgress: (progress) => {
        if (progress.fraction !== null) fractions.push(progress.fraction);
      },
    });
    expect(upload).toMatchObject({
      filename: "vod.mp4",
      size_bytes: 12,
      duration_s: 360,
    });
    expect(fractions).toEqual([0, 0.25, 0.5, 0.75, 1]);
    const { job: uploadedJob } = await uploadClient.createJob({
      vod: "9000000001",
      upload_id: upload.upload_id,
    });
    expect(uploadedJob.video_source).toBe("upload");
    expect(uploadedJob.video_path).toBeNull();

    for (const badFile of [
      new File(["a"], "vod.txt"),
      new File([], "vod.mp4"),
    ]) {
      await expect(uploadClient.uploadVideo(badFile)).rejects.toMatchObject({
        status: 422,
        error: { code: "invalid_video_upload" },
      });
    }
    const controller = new AbortController();
    controller.abort();
    await expect(
      uploadClient.uploadVideo(file, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("validates saved profiles and keeps them across clients", async () => {
    const defaults = await client.getProfiles();
    expect(defaults.profiles.map((profile) => profile.profile_id)).toEqual([
      "clips",
      "clips_highlights",
      "highlights",
    ]);
    const invalid: Array<[unknown, string]> = [
      [{ profiles: [], default_profile_id: "clips" }, "invalid_request"],
      [
        {
          profiles: [...defaults.profiles, { ...defaults.profiles[0] }],
          default_profile_id: "clips",
        },
        "invalid_profiles",
      ],
      [
        {
          profiles: [
            defaults.profiles[0],
            defaults.profiles[1],
            { ...defaults.profiles[2], builtin: false },
          ],
          default_profile_id: "clips",
        },
        "invalid_profiles",
      ],
      [
        {
          profiles: defaults.profiles.slice(0, 2),
          default_profile_id: "clips",
        },
        "invalid_profiles",
      ],
      [
        { profiles: defaults.profiles, default_profile_id: "missing" },
        "invalid_profiles",
      ],
      [
        {
          profiles: [{ ...defaults.profiles[0], extra: true }],
          default_profile_id: "clips",
        },
        "invalid_request",
      ],
      [
        {
          profiles: [{ ...defaults.profiles[0], name: "  " }],
          default_profile_id: "clips",
        },
        "invalid_request",
      ],
    ];
    for (const [request, code] of invalid) {
      await expect(
        client.updateProfiles(request as never),
      ).rejects.toMatchObject({
        status: 422,
        error: { code },
      });
    }

    const saved = {
      profiles: defaults.profiles.map((profile, index) =>
        index === 0 ? { ...profile, name: "Mine" } : profile,
      ),
      default_profile_id: "highlights",
    };
    await expect(client.updateProfiles(saved)).resolves.toEqual(saved);
    const other = createMockClient(() => now);
    await expect(other.getProfiles()).resolves.toEqual(saved);
  });
});

describe("mock lookup, channels and timeline", () => {
  it("serves lookup failures and tracks active and finished jobs", async () => {
    await expect(client.lookupVod("bad")).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_vod_link" },
    });
    for (const [vod, status, code] of [
      ["9000000090", 503, "twitch_credentials_missing"],
      ["9000000091", 502, "upstream_unavailable"],
      ["9000000092", 422, "vod_unsupported"],
      ["9000000093", 422, "vod_unsupported"],
      ["9000000004", 404, "vod_unavailable"],
    ] as const) {
      await expect(client.lookupVod(vod)).rejects.toMatchObject({
        status,
        error: { code },
      });
    }
    const live = await client.lookupVod("9000000093").catch((error) => error);
    expect(live.error.details).toEqual({ reason: "live" });

    const info = await client.lookupVod(" 9000000001 ");
    expect(info).toMatchObject({
      video_id: "9000000001",
      existing_job_id: null,
      active_job_id: null,
    });
    const { job } = await client.createJob({ vod: "9000000001" });
    expect((await client.lookupVod("9000000001")).active_job_id).toBe(
      job.job_id,
    );
    now += 14 * MOCK_STEP_MS;
    const done = await client.lookupVod("9000000001");
    expect(done.active_job_id).toBeNull();
    expect(done.existing_job_id).toBe(job.job_id);
  });

  it("lists channels, special channels and validates query limits", async () => {
    await expect(client.getChannelVods("user_001", 0)).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_request" },
    });
    await expect(client.getChannelVods("user_001", 101)).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_request" },
    });
    await expect(client.getChannelVods("user_001", 1.5)).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_request" },
    });
    await expect(client.getChannelVods("bad name")).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_channel" },
    });
    await expect(client.getChannelVods("9000000001")).rejects.toMatchObject({
      status: 422,
      error: { code: "invalid_channel" },
    });
    await expect(
      client.getChannelVods("unknown_channel"),
    ).rejects.toMatchObject({
      status: 404,
      error: { code: "channel_not_found" },
    });
    await expect(client.getChannelVods("no_credentials")).rejects.toMatchObject(
      {
        status: 503,
        error: {
          code: "twitch_credentials_missing",
          details: { missing: ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"] },
        },
      },
    );
    await expect(client.getChannelVods("twitch_error")).rejects.toMatchObject({
      status: 502,
      error: { code: "upstream_unavailable" },
    });
    expect(await client.getChannelVods("empty_channel")).toMatchObject({
      vods: [],
      truncated: false,
    });
    const all = await client.getChannelVods("User_001");
    expect(all.channel.login).toBe("user_001");
    expect(all.vods).toHaveLength(5);
    expect(all.truncated).toBe(false);
    expect(
      all.vods.find((vod) => vod.video_id === "9000000002")?.analyzed,
    ).toBe(true);
    const limited = await client.getChannelVods("user_001", 2);
    expect(limited.vods).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    const long = await client.getChannelVods("long_titles", 1);
    expect(long.vods[0].title.startsWith(mockLongTitle(""))).toBe(true);
  });

  it("validates timeline bounds and prepares filmstrips", async () => {
    const job = await finished();
    const first = await client.getClipTimeline(job.job_id, "c001");
    expect(first.start_s).toBe(88);
    expect(first.end_s).toBe(178);
    expect(first.step_s).toBe(0.1);
    expect(first.filmstrip.status).toBe("preparing");
    expect(first.filmstrip.url).toBeNull();
    now += MOCK_RENDER_STEP_MS;
    const second = await client.getClipTimeline(job.job_id, "c001");
    expect(second.filmstrip.status).toBe("ready");
    expect(second.filmstrip.url).toMatch(/^data:image\/svg\+xml,/);

    for (const params of [
      { start_s: Number.NaN },
      { end_s: Infinity },
      { start_s: 10, end_s: 10 },
      { start_s: 20, end_s: 10 },
      { start_s: -1, end_s: 10 },
      { start_s: 0, end_s: 601 },
      { start_s: 0, end_s: 361 },
    ]) {
      await expect(
        client.getClipTimeline(job.job_id, "c001", params),
      ).rejects.toMatchObject({ status: 422 });
    }
    const wide = await client.getClipTimeline(job.job_id, "c001", {
      start_s: 0,
      end_s: 360,
    });
    expect(wide.end_s - wide.start_s).toBeLessThanOrEqual(180);
    expect(wide.start_s).toBe(43);
    expect(wide.end_s).toBe(223);

    const noMedia = await finished("9000000007");
    const timeline = await client.getClipTimeline(noMedia.job_id, "c001");
    expect(timeline.filmstrip).toMatchObject({
      status: "unavailable",
      reason: "source_unavailable",
      url: null,
    });
  });

  it("escapes avatar and thumbnail SVG content and keeps deterministic data URLs", () => {
    const avatar = decodeURIComponent(
      mockAvatarUrl("user_001").replace("data:image/svg+xml,", ""),
    );
    expect(avatar).toContain(">US<");
    const hostileAvatar = decodeURIComponent(
      mockAvatarUrl('<a&"b').replace("data:image/svg+xml,", ""),
    );
    expect(hostileAvatar).toContain("&lt;A");
    expect(hostileAvatar).not.toContain("<a&");
    const emptyAvatar = decodeURIComponent(
      mockAvatarUrl("___").replace("data:image/svg+xml,", ""),
    );
    expect(emptyAvatar).toContain(">?<");

    const thumb = decodeURIComponent(
      mockThumbnailUrl("9000000001", '<script>&"').replace(
        "data:image/svg+xml,",
        "",
      ),
    );
    expect(thumb).toContain("&lt;script&gt;&amp;&quot;");
    expect(thumb).not.toContain("<script>");
    expect(mockThumbnailUrl("v", "a")).toBe(mockThumbnailUrl("v", "a"));
    expect(mockLongTitle("My Title")).toContain("My Title");
    expect(DEFAULT_JOB_OPTIONS.outputs).toEqual({
      clips: true,
      highlights: false,
    });
  });
});
