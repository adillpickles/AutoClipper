// The UI and clip-quality pass's API additions (#302) in the in-browser mock: caption options,
// a done job's automatic render progress, the VOD lookup's earlier jobs, deleting a Library
// row, and the fixtures' score fields. tests/api/test_pass_api.py checks the same on the server.

import { beforeEach, describe, expect, it } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import { ApiRequestError } from "@/lib/api/errors";
import { LOCAL_AUDIO_MESSAGE } from "@/lib/api/stages";
import {
  BUILTIN_PROFILES,
  captionOptionsFrom,
  createMockClient,
  MOCK_RENDER_STEP_MS,
  MOCK_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import type {
  AnalysisResult,
  ApiError,
  Candidate,
  CreateJobRequest,
  Grade,
} from "@/lib/api/types";

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
/** A job is queued for one step, then runs nine: done 20 s after it was created. */
const JOB_MS = 10 * MOCK_STEP_MS;
const OPTIONS = {
  text_color: "#00ff7f",
  stroke_color: "#000000",
  highlight_color: "#FFd700",
};
const STORED = {
  text_color: "#00FF7F",
  stroke_color: "#000000",
  highlight_color: "#FFD700",
  placement: null,
  placement_y: null,
};
const CLIP = {
  candidate_id: "c001",
  start_s: 118,
  end_s: 148,
  layout: "center_crop" as const,
};

let now = T0;
let client: ApiClient;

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

async function finishedJob(request: Partial<CreateJobRequest> = {}) {
  const { job } = await client.createJob({ vod: "9000000001", ...request });
  now += JOB_MS;
  return client.getJob(job.job_id);
}

beforeEach(() => {
  resetMockStore();
  now = T0;
  client = createMockClient(() => now, 0);
});

describe("mock caption options", () => {
  it("checks every field and names the bad one", async () => {
    const job = await finishedJob();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ text_color: "red" }, "caption_options.text_color"],
      [{ stroke_color: "#12345" }, "caption_options.stroke_color"],
      [{ highlight_color: "#GGGGGG" }, "caption_options.highlight_color"],
      [{ placement: "middle" }, "caption_options.placement"],
      [{ placement_y: -0.1 }, "caption_options.placement_y"],
      [{ placement_y: 1.1 }, "caption_options.placement_y"],
      [{ placement_y: "0.5" }, "caption_options.placement_y"],
      [{ font: "serif" }, "caption_options.font"],
    ];
    for (const [options, field] of cases) {
      const bad = options as never;
      for (const call of [
        client.createJob({ vod: "9000000002", caption_options: bad }),
        client.createExport({
          job_id: job.job_id,
          ...CLIP,
          captions: true,
          caption_options: bad,
        }),
        client.createHighlights({
          job_id: job.job_id,
          captions: true,
          caption_options: bad,
        }),
      ]) {
        const error = await apiError(call);
        expect([error.status, error.code, error.details]).toEqual([
          422,
          "invalid_request",
          { fields: [field] },
        ]);
      }
    }
  });

  it("upper-cases colours and treats an empty object as none", () => {
    expect(captionOptionsFrom({ ...OPTIONS, placement: "top" }, "x")).toEqual({
      ...STORED,
      placement: "top",
    });
    expect(captionOptionsFrom({ placement_y: 0.42 }, "x")).toEqual({
      ...STORED,
      text_color: null,
      stroke_color: null,
      highlight_color: null,
      placement_y: 0.42,
    });
    expect(captionOptionsFrom({}, "x")).toBeNull();
    expect(captionOptionsFrom({ text_color: null }, "x")).toBeNull();
    expect(captionOptionsFrom({ placement_y: null }, "x")).toBeNull();
    expect(captionOptionsFrom(null, "x")).toBeNull();
  });

  it("keeps a dragged caption height on a render and reuses only the same one", async () => {
    const job = await finishedJob();
    const body = {
      job_id: job.job_id,
      captions: true,
      caption_options: { placement_y: 0.25 },
    };
    const first = await client.createHighlights(body);
    const same = await client.createHighlights({
      ...body,
      caption_options: { placement_y: 0.25 },
    });
    const moved = await client.createHighlights({
      ...body,
      caption_options: { placement_y: 0.75 },
    });
    expect(first.highlights.caption_options).toEqual({
      ...STORED,
      text_color: null,
      stroke_color: null,
      highlight_color: null,
      placement_y: 0.25,
    });
    expect(same.created).toBe(false);
    expect(same.highlights.highlights_id).toBe(first.highlights.highlights_id);
    expect(moved.created).toBe(true);
  });

  it("reads the Bottom placement (before #353) as the style's own, like the server", () => {
    expect(
      captionOptionsFrom({ ...OPTIONS, placement: "bottom" }, "x"),
    ).toEqual({ ...STORED, placement: null });
    expect(captionOptionsFrom({ placement: "bottom" }, "x")).toBeNull();
  });

  it("echoes a job's options and keeps them on a reuse", async () => {
    const job = await finishedJob({
      caption_options: { ...OPTIONS, placement: "center" },
    });
    const plain = await finishedJob({ vod: "9000000002", caption_options: {} });

    expect(job.options?.caption_options).toEqual({
      ...STORED,
      placement: "center",
    });
    expect(plain.options?.caption_options ?? null).toBeNull();
    const reused = await client.createJob({ vod: "9000000001" });
    expect(reused.created).toBe(false);
    expect(reused.job.options?.caption_options?.placement).toBe("center");
  });

  it("echoes them on exports and reuses only the same look", async () => {
    const job = await finishedJob();
    const body = {
      job_id: job.job_id,
      ...CLIP,
      captions: true,
      caption_options: OPTIONS,
    };

    const first = await client.createExport(body);
    const same = await client.createExport({
      ...body,
      caption_options: { ...STORED },
    });
    const other = await client.createExport({
      ...body,
      caption_options: { placement: "top" },
    });
    const plain = await client.createExport({ ...body, caption_options: null });

    expect(first.created).toBe(true);
    expect(first.export.caption_options).toEqual(STORED);
    expect([same.created, same.export.export_id]).toEqual([
      false,
      first.export.export_id,
    ]);
    expect(other.created).toBe(true);
    expect(plain.created).toBe(true);
    expect(plain.export.caption_options ?? null).toBeNull();
    // Without captions the options don't matter, like the style.
    const off = await client.createExport({ ...body, captions: false });
    const offAgain = await client.createExport({
      ...body,
      captions: false,
      caption_options: { placement: "top" },
    });
    expect(offAgain.export.export_id).toBe(off.export.export_id);
  });

  it("echoes them on highlights videos and reuses only the same look", async () => {
    const job = await finishedJob();
    const body = {
      job_id: job.job_id,
      captions: true,
      caption_options: OPTIONS,
    };

    const first = await client.createHighlights(body);
    const same = await client.createHighlights(body);
    const plain = await client.createHighlights({
      ...body,
      caption_options: null,
    });

    expect(first.highlights.caption_options).toEqual(STORED);
    expect(same.highlights.highlights_id).toBe(first.highlights.highlights_id);
    expect(plain.created).toBe(true);
  });

  it("saves them on profiles; the built-ins have none", async () => {
    const settings = await client.getProfiles();
    expect(
      settings.profiles.map((profile) => profile.caption_options ?? null),
    ).toEqual([null, null, null]);
    const custom = {
      profile_id: "green",
      name: "Green captions",
      builtin: false,
      outputs: { clips: true, highlights: false },
      layout: null,
      caption_style: "karaoke" as const,
      captions: true,
      clip_length: "auto" as const,
      caption_options: { ...OPTIONS, placement: "center" as const },
    };

    const bad = await apiError(
      client.updateProfiles({
        profiles: [
          ...BUILTIN_PROFILES,
          { ...custom, caption_options: { ...STORED, text_color: "green" } },
        ],
        default_profile_id: "clips",
      }),
    );
    const saved = await client.updateProfiles({
      profiles: [...BUILTIN_PROFILES, custom],
      default_profile_id: "green",
    });

    expect(bad.details).toEqual({
      fields: ["profiles.3.caption_options.text_color"],
    });
    expect(saved.profiles[3].caption_options).toEqual({
      ...STORED,
      placement: "center",
    });
    expect((await client.getProfiles()).profiles[3].caption_options).toEqual({
      ...STORED,
      placement: "center",
    });
  });

  it("says the mock applies them", async () => {
    expect((await client.getHealth()).caption_options).toBe(true);
  });
});

describe("mock automatic renders", () => {
  beforeEach(() => {
    client = createMockClient(() => now, 0, { autoExportTop: 2 });
  });

  it("counts a done job's own renders as they finish", async () => {
    const { job } = await client.createJob({
      vod: "9000000001",
      outputs: { clips: true, highlights: true },
    });
    expect(job.automatic_renders).toBeNull();
    now += JOB_MS;

    const done = await client.getJob(job.job_id);
    expect(done.automatic_renders).toEqual({
      total: 3,
      done: 0,
      failed: 0,
      queuing: false,
    });
    now += 30 * MOCK_RENDER_STEP_MS;
    const later = await client.getJob(job.job_id);
    expect(later.automatic_renders).toEqual({
      total: 3,
      done: 3,
      failed: 0,
      queuing: false,
    });
    const [summary] = await client.getJobStatuses([job.job_id]);
    expect(summary.automatic_renders).toEqual(later.automatic_renders);
    expect(
      [...summary.exports, ...summary.highlights].every((r) => r.automatic),
    ).toBe(true);
  });

  it("gives them the job's caption options, only with captions on", async () => {
    const styled = await finishedJob({ caption_options: { placement: "top" } });
    const silent = await finishedJob({
      vod: "9000000002",
      captions: false,
      caption_options: { placement: "top" },
    });

    const [withCaptions] = await client.getJobStatuses([styled.job_id]);
    for (const render of withCaptions.exports) {
      const exported = await client.getExport(render.render_id);
      expect(exported.caption_options?.placement).toBe("top");
    }
    const [without] = await client.getJobStatuses([silent.job_id]);
    for (const render of without.exports) {
      const exported = await client.getExport(render.render_id);
      expect(exported.caption_options ?? null).toBeNull();
    }
  });
});

describe("mock audio stage of a job with its own video file", () => {
  it("says it converts the file's audio, without a fraction", async () => {
    // In the audio stage: queued one step, then three stages of one step each.
    const inAudio = async (request: CreateJobRequest) => {
      resetMockStore();
      now = T0;
      const { job } = await client.createJob(request);
      now += 5 * MOCK_STEP_MS;
      return (await client.getJob(job.job_id)).progress;
    };

    const converting = await inAudio({
      vod: "9000000001",
      video_path: "/videos/vod.mp4",
    });
    const downloading = await inAudio({ vod: "9000000001" });

    expect(converting?.stage).toBe("downloading_audio");
    expect(converting?.message).toBe(LOCAL_AUDIO_MESSAGE);
    expect(converting?.stage_fraction).toBeNull();
    expect(downloading?.stage).toBe("downloading_audio");
    expect(downloading?.message).toBe("Downloading audio");
    expect(downloading?.stage_fraction).not.toBeNull();
  });
});

describe("mock VOD lookup of earlier jobs", () => {
  it("names the finished job, when it finished, and the running one", async () => {
    const before = await client.lookupVod("9000000001");
    expect(before.existing_job_id).toBeNull();
    expect(before.existing_job_finished_at).toBeNull();
    expect(before.active_job_id).toBeNull();

    const done = await finishedJob();
    const { job: running } = await client.createJob({
      vod: "9000000001",
      clip_length: "long",
    });

    const after = await client.lookupVod("9000000001");
    expect(after.existing_job_id).toBe(done.job_id);
    expect(after.existing_job_finished_at).toBe(done.finished_at);
    expect(after.active_job_id).toBe(running.job_id);
  });
});

describe("mock delete of a Library row", () => {
  it("removes the older analyses with it, so a new run starts afresh", async () => {
    const first = await finishedJob();
    const { job: again } = await client.createJob({
      vod: "9000000001",
      reanalyze: true,
    });
    now += JOB_MS;

    const deleted = await client.deleteJob(again.job_id);

    expect(deleted.deleted_job_ids).toEqual([again.job_id, first.job_id]);
    expect((await client.listJobs()).items).toEqual([]);
    const fresh = await client.createJob({ vod: "9000000001" });
    expect(fresh.created).toBe(true);
  });

  it("refuses while an analysis of the row still runs", async () => {
    const done = await finishedJob();
    await client.createJob({ vod: "9000000001", reanalyze: true });

    const error = await apiError(client.deleteJob(done.job_id));

    expect([error.status, error.code]).toEqual([409, "job_in_progress"]);
    expect((await client.getJob(done.job_id)).state).toBe("done");
  });
});

describe("fixture score fields", () => {
  // Each letter's band of points (docs/ml/scores-and-grades.md § 2).
  const BANDS: Record<Grade, [number, number]> = {
    A: [80, 100],
    B: [60, 80],
    C: [40, 60],
    D: [0, 40],
  };
  const WEIGHTS = { chat: 0.45, audio: 0.3, viewer_clips: 0.25 } as const;
  // The mock's results for the scenarios with candidates: the example, no clips, chat missing.
  let candidates: Candidate[] = [];

  beforeEach(async () => {
    const results: AnalysisResult[] = [];
    for (const vod of ["9000000001", "9000000002", "9000000003"]) {
      const job = await finishedJob({ vod });
      results.push(await client.getResult(job.job_id));
    }
    candidates = results.flatMap((result) => result.candidates);
  });

  it("spread on the fixed scale, with the grades and the score agreeing", () => {
    const graded = candidates.filter(
      (candidate): candidate is Required<Candidate> =>
        candidate.grades !== undefined,
    );
    expect(graded.length).toBe(candidates.length - 1);
    for (const candidate of graded) {
      expect(Number.isInteger(candidate.display_score)).toBe(true);
      const families = Object.entries(candidate.grades) as Array<
        [keyof typeof WEIGHTS, { grade: Grade | null; note: string }]
      >;
      // The score is a weighted mean of the available grades' points, so it can't sit below
      // the weighted mean of their bands' floors, nor above that of their ceilings.
      const available = families.filter(([, g]) => g.grade !== null);
      const total = available.reduce((sum, [f]) => sum + WEIGHTS[f], 0);
      const floor =
        available.reduce(
          (sum, [f, g]) => sum + WEIGHTS[f] * BANDS[g.grade as Grade][0],
          0,
        ) / total;
      const ceiling =
        available.reduce(
          (sum, [f, g]) => sum + WEIGHTS[f] * BANDS[g.grade as Grade][1],
          0,
        ) / total;
      expect(candidate.display_score).toBeGreaterThanOrEqual(Math.floor(floor));
      expect(candidate.display_score).toBeLessThanOrEqual(Math.ceil(ceiling));
      for (const [, grade] of families)
        expect(grade.note.length).toBeGreaterThan(0);
      // One plain sentence: the numbers live in signal_details.
      expect(candidate.reason).not.toMatch(/[0-9]/);
    }
    const scores = graded.map((candidate) => candidate.display_score);
    expect(Math.max(...scores) - Math.min(...scores)).toBeGreaterThan(30);
  });

  it("includes an unavailable audio grade and a candidate from before the fields", () => {
    const audioGone = candidates.filter(
      (candidate) => candidate.grades?.audio.grade === null,
    );
    expect(audioGone.length).toBeGreaterThan(0);
    expect(audioGone[0].grades?.audio.note).toMatch(/leaves it out/);
    const old = candidates.filter(
      (candidate) => candidate.grades === undefined,
    );
    expect(old).toHaveLength(1);
    expect(old[0].display_score).toBeUndefined();
  });
});
