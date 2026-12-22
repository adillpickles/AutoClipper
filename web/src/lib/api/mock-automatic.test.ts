// The in-browser mock's automatic outputs (#268, contract § 6.1a): like `autoclipper serve
// --jobs mock`, a finished job renders its top clips with its own layout, captions and caption
// style, and a highlights video when it asked for one, and the results page's default requests
// get them back. tests/api/test_automatic_outputs.py checks the same behaviour on the server.

import { beforeEach, describe, expect, it } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import {
  createMockClient,
  MOCK_RENDER_STEP_MS,
  MOCK_STACKED_FALLBACK_NOTE,
  MOCK_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import type {
  CreateExportRequest,
  CreateJobRequest,
  Export,
  JobSummary,
} from "@/lib/api/types";
import {
  automaticExportRequest,
  automaticHighlightsRequest,
  automaticLook,
} from "@/lib/automatic-outputs";
import { effectiveClipCount } from "@/lib/clip-count";

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
/** A job is queued for one step, then runs nine: done 20 s after it was created. */
const JOB_MS = 10 * MOCK_STEP_MS;
const STREAM_ORDER = [
  { candidate_id: "c003", start_s: 40, end_s: 62 },
  { candidate_id: "c001", start_s: 118, end_s: 148 },
  { candidate_id: "c002", start_s: 251.5, end_s: 276.5 },
];

let now = T0;
let client: ApiClient;

function mockClient(options: Parameters<typeof createMockClient>[2] = {}) {
  return createMockClient(() => now, 0, { autoExportTop: 10, ...options });
}

async function finishedJob(request: Partial<CreateJobRequest> = {}) {
  const { job } = await client.createJob({ vod: "9000000001", ...request });
  now += JOB_MS;
  expect((await client.getJob(job.job_id)).state).toBe("done");
  return job.job_id;
}

async function summary(jobId: string): Promise<JobSummary> {
  return (await client.getJobStatuses([jobId]))[0];
}

/** The results page's default export requests for a job (`use-clip-exports.ts`). */
async function pageRequests(jobId: string): Promise<CreateExportRequest[]> {
  const health = await client.getHealth();
  const job = await client.getJob(jobId);
  const look = automaticLook(
    job.options,
    health.captions_available,
    health.caption_styles,
  );
  const result = await client.getResult(jobId);
  const requests: CreateExportRequest[] = [];
  for (const candidate of result.candidates.slice(
    0,
    effectiveClipCount(result, job.options),
  )) {
    const media = await client.getCandidateMedia(jobId, candidate.candidate_id);
    const request = automaticExportRequest(
      jobId,
      candidate,
      media.export,
      job.options,
      look,
    );
    if (request) requests.push(request);
  }
  return requests;
}

async function exportsOf(jobId: string): Promise<Export[]> {
  return Promise.all(
    (await summary(jobId)).exports.map((r) => client.getExport(r.render_id)),
  );
}

beforeEach(() => {
  resetMockStore();
  now = T0;
  client = mockClient();
});

describe("the mock's automatic outputs (#268)", () => {
  it.each([
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ])(
    "makes clips %s and a highlights video %s, as the job asked",
    async (clips, highlights) => {
      const jobId = await finishedJob({ outputs: { clips, highlights } });

      const found = await summary(jobId);
      expect(found.exports.map((r) => r.candidate_id).sort()).toEqual(
        clips ? ["c001", "c002", "c003"] : [],
      );
      expect(found.highlights).toHaveLength(highlights ? 1 : 0);
      if (highlights) {
        const video = await client.getHighlights(found.highlights[0].render_id);
        // The top moments as generated, in stream order, captioned like the clips.
        expect(video).toMatchObject({
          segments: STREAM_ORDER,
          order: "chronological",
          captions: true,
          caption_style: null,
        });
        // Queued after the clips, so it renders after them.
        if (clips) {
          now += 60_000;
          const done = await client.getHighlights(video.highlights_id);
          const finished = await exportsOf(jobId);
          expect(
            finished.every((e) => e.finished_at! <= done.started_at!),
          ).toBe(true);
        }
      }
    },
  );

  it("uses the job's clip count for automatic clips and the highlights default", async () => {
    const jobId = await finishedJob({
      clip_count: 2,
      outputs: { clips: true, highlights: true },
    });

    const found = await summary(jobId);
    expect(found.exports.map((r) => r.candidate_id).sort()).toEqual([
      "c001",
      "c002",
    ]);
    const video = await client.getHighlights(found.highlights[0].render_id);
    expect(video.segments.map((s) => s.candidate_id)).toEqual(["c001", "c002"]);
    const implicit = await client.createHighlights({ job_id: jobId });
    expect(implicit.highlights.segments.map((s) => s.candidate_id)).toEqual([
      "c001",
      "c002",
    ]);
  });

  it("starts no new renders when the results of a job with caption options open (#313)", async () => {
    const jobId = await finishedJob({
      layout: "stacked",
      caption_options: { text_color: "#00ff00", placement: "top" },
      outputs: { clips: true, highlights: true },
    });
    const made = await summary(jobId);
    const requestOptions = {
      text_color: "#00FF00",
      stroke_color: null,
      highlight_color: null,
      placement: "top",
    };
    const options = { ...requestOptions, placement_y: null };
    // The job's own renders carry its options, as the server's do.
    for (const exp of await exportsOf(jobId)) {
      expect(exp.caption_options).toEqual(options);
    }

    // The results page's default requests, and the highlights dialog's automatic one.
    const requests = await pageRequests(jobId);
    const health = await client.getHealth();
    const job = await client.getJob(jobId);
    const look = automaticLook(
      job.options,
      health.captions_available,
      health.caption_styles,
    );
    const result = await client.getResult(jobId);
    const reel = automaticHighlightsRequest(
      jobId,
      result.candidates.slice(0, 10),
      () => undefined,
      look,
    );
    const clips = await Promise.all(
      requests.map((r) => client.createExport(r)),
    );
    const video = await client.createHighlights(reel!);

    expect(requests.map((r) => r.caption_options)).toEqual(
      requests.map(() => requestOptions),
    );
    expect(reel?.caption_options).toEqual(requestOptions);
    expect(clips.map((c) => c.created)).toEqual(requests.map(() => false));
    expect(video.created).toBe(false);
    const after = await summary(jobId);
    expect(after.exports).toHaveLength(made.exports.length);
    expect(after.highlights).toHaveLength(1);
  });

  it("uses the job's layout, captions and caption style", async () => {
    const jobId = await finishedJob({
      layout: "stacked",
      caption_style: "bold",
      outputs: { clips: true, highlights: true },
    });

    const exports = await exportsOf(jobId);
    expect(
      new Set(
        exports.map((e) => [e.layout, e.captions, e.caption_style].join()),
      ),
    ).toEqual(new Set(["stacked,true,bold"]));
    const video = await client.getHighlights(
      (await summary(jobId)).highlights[0].render_id,
    );
    expect(video).toMatchObject({ captions: true, caption_style: "bold" });
  });

  it("leaves captions and their style off when the job turned captions off", async () => {
    const jobId = await finishedJob({
      captions: false,
      caption_style: "karaoke",
      layout: "fit",
    });

    const exports = await exportsOf(jobId);
    expect(
      new Set(
        exports.map((e) => [e.layout, e.captions, e.caption_style].join()),
      ),
    ).toEqual(new Set(["fit,false,"]));
  });

  it("makes nothing for a VOD without exportable media", async () => {
    const jobId = await finishedJob({
      vod: "9000000007",
      outputs: { clips: true, highlights: true },
    });

    const found = await summary(jobId);
    expect([found.exports, found.highlights]).toEqual([[], []]);
  });

  it("hands the results page's default requests the same renders", async () => {
    const jobId = await finishedJob({
      layout: "screenshare",
      caption_style: "minimal",
      outputs: { clips: true, highlights: true },
    });
    const made = await summary(jobId);

    const clips = await Promise.all(
      (await pageRequests(jobId)).map((r) => client.createExport(r)),
    );
    const result = await client.getResult(jobId);
    const look = automaticLook(
      (await client.getJob(jobId)).options,
      true,
      undefined,
    );
    const reel = automaticHighlightsRequest(
      jobId,
      result.candidates.slice(0, 10),
      () => undefined,
      { ...look, caption_style: "minimal" },
    );
    const video = await client.createHighlights(reel!);

    expect(clips.map((c) => c.created)).toEqual([false, false, false]);
    expect(new Set(clips.map((c) => c.export.export_id))).toEqual(
      new Set(made.exports.map((r) => r.render_id)),
    );
    expect(video.created).toBe(false);
    expect(video.highlights.highlights_id).toBe(made.highlights[0].render_id);
    expect((await summary(jobId)).exports).toHaveLength(3);
  });

  it("queues the outputs a reuse adds to a finished job, once", async () => {
    const jobId = await finishedJob({
      outputs: { clips: false, highlights: false },
    });
    expect((await summary(jobId)).exports).toEqual([]);

    const reused = await client.createJob({
      vod: "9000000001",
      outputs: { highlights: true },
    });

    expect(reused.created).toBe(false);
    expect(reused.job.options?.outputs).toEqual({
      clips: true,
      highlights: true,
    });
    let found = await summary(jobId);
    expect([found.exports.length, found.highlights.length]).toEqual([3, 1]);

    await client.createJob({
      vod: "9000000001",
      outputs: { clips: true, highlights: true },
    });
    found = await summary(jobId);
    expect([found.exports.length, found.highlights.length]).toEqual([3, 1]);
  });

  it("makes the outputs a reuse added to a running job when it finishes", async () => {
    const { job } = await client.createJob({ vod: "9000000001" });
    now += 3 * MOCK_STEP_MS;

    await client.createJob({
      vod: "9000000001",
      outputs: { highlights: true },
    });
    expect((await summary(job.job_id)).highlights).toEqual([]);
    now += JOB_MS;

    const found = await summary(job.job_id);
    expect([found.exports.length, found.highlights.length]).toEqual([3, 1]);
  });

  it("renders user work first, and a request matching a waiting one moves it up", async () => {
    const first = await finishedJob({
      outputs: { clips: true, highlights: true },
    });
    now += MOCK_RENDER_STEP_MS; // the first automatic clip starts
    // Then, together: a user's trim of the same job, and the highlights dialog asking for
    // the job's video.
    const trim = await client.createExport({
      job_id: first,
      candidate_id: "c002",
      start_s: 250,
      end_s: 270,
      layout: "center_crop",
      captions: false,
    });
    const reelId = (await summary(first)).highlights[0].render_id;
    const result = await client.getResult(first);
    const asked = await client.createHighlights(
      automaticHighlightsRequest(
        first,
        result.candidates.slice(0, 10),
        () => undefined,
        { captions: true, caption_style: null },
      )!,
    );
    expect([asked.created, asked.highlights.highlights_id]).toEqual([
      false,
      reelId,
    ]);

    now += 120_000;
    const starts = new Map<string, string>();
    for (const e of await exportsOf(first))
      starts.set(e.export_id, e.started_at!);
    const video = await client.getHighlights(reelId);
    starts.set(reelId, video.started_at!);
    const order = [...starts].sort((a, b) => a[1].localeCompare(b[1]));
    const auto = new Map(
      (await summary(first)).exports.map((r) => [r.candidate_id, r.render_id]),
    );
    // The first automatic clip started before anyone asked; then the trim and the promoted
    // video, then the waiting clips.
    expect(order.map(([id]) => id).slice(0, 3)).toEqual([
      auto.get("c001"),
      trim.export.export_id,
      reelId,
    ]);
  });

  it("keeps at most the cap of automatic renders waiting, dropping the oldest", async () => {
    client = mockClient({ autoExportTop: 2, maxQueuedAutoRenders: 2 });
    const first = await finishedJob({
      outputs: { clips: true, highlights: true },
    });
    const second = (await client.createJob({ vod: "9000000003" })).job.job_id;
    now += MOCK_RENDER_STEP_MS; // the first automatic clip starts
    // User trims hold the render worker past the second job's finish.
    for (let i = 0; i < 10; i++) {
      await client.createExport({
        job_id: first,
        candidate_id: "c003",
        start_s: 40 + i,
        end_s: 60 + i,
        layout: "center_crop",
        captions: true,
      });
    }
    now += JOB_MS;
    expect((await client.getJob(second)).state).toBe("done");

    // The older job's waiting clip and video were dropped for the newer job's clips.
    const older = await summary(first);
    expect(older.highlights).toEqual([]);
    expect(
      older.exports
        .filter((r) => r.candidate_id !== "c003")
        .map((r) => r.candidate_id),
    ).toEqual(["c001"]);
    expect((await summary(second)).exports).toHaveLength(2);
  });

  it("cancels a deleted job's waiting automatic renders", async () => {
    const jobId = await finishedJob({ outputs: { highlights: true } });
    const reelId = (await summary(jobId)).highlights[0].render_id;
    now += MOCK_RENDER_STEP_MS / 2; // the first clip hasn't started yet

    await client.deleteJob(jobId);

    await expect(client.getHighlights(reelId)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("says why a finished automatic clip fell back, as the server does", async () => {
    // The sample video has no facecam, so a stacked clip renders as a center crop.
    const jobId = await finishedJob({ layout: "stacked" });
    now += 60_000;

    const exports = await exportsOf(jobId);
    expect(new Set(exports.map((e) => e.state))).toEqual(new Set(["done"]));
    expect(
      new Set(
        exports.map((e) => [e.effective_layout, e.layout_note].join(" | ")),
      ),
    ).toEqual(new Set([`center_crop | ${MOCK_STACKED_FALLBACK_NOTE}`]));
  });

  it("queues no clips for a job that made none, so its video goes first", async () => {
    const jobId = await finishedJob({
      outputs: { clips: false, highlights: true },
    });

    const found = await summary(jobId);
    expect(found.exports).toEqual([]);
    now += MOCK_RENDER_STEP_MS;
    const video = await client.getHighlights(found.highlights[0].render_id);
    expect(video.state).toBe("running");
  });
});
