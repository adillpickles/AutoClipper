// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ResultsScreen } from "@/components/results-screen";
import { TopBarSlotContext } from "@/components/shell/top-bar-title";
import { focusableWithin } from "@/components/ui/dialog";
import { createMockClient, MOCK_STEP_MS, resetMockStore } from "@/lib/api/mock";
import type {
  AnalysisResult,
  CandidateMedia,
  CreateExportRequest,
  CreateHighlightsRequest,
  Export,
  HighlightsVideo,
  JobOptions,
} from "@/lib/api/types";
import { clearRememberedTrim, rememberTrim } from "@/lib/job-state";
import { makeJob, makeSummary, startAt } from "@/test/results-page";

const params = vi.hoisted(() => ({ jobId: "job_1" }));

const api = vi.hoisted(() => ({
  getJob: vi.fn(),
  getJobStatuses: vi.fn(),
  getHealth: vi.fn(),
  getResult: vi.fn(),
  getCandidateMedia: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  createHighlights: vi.fn(),
  getHighlights: vi.fn(),
  getArchiveStatus: vi.fn(),
  resolveUrl: vi.fn((url: string) => url),
  reanalyzeJob: vi.fn(),
}));

const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", async () => {
  const { useTestPathname, useTestSearchParams } =
    await import("@/test/results-page");
  return {
    useParams: () => params,
    useRouter: () => router,
    usePathname: useTestPathname,
    useSearchParams: useTestSearchParams,
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => api,
}));

// jsdom can't decode video, so a poster frame never arrives unless a test provides one.
const poster = vi.hoisted(() => ({
  clipPoster: vi.fn((): Promise<string> => new Promise(() => undefined)),
}));

vi.mock("@/lib/clip-poster", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  clipPoster: poster.clipPoster,
}));

const RESULT: AnalysisResult = {
  schema_version: "1.0",
  generated_at: "2026-11-20T12:00:00Z",
  vod: {
    video_id: "9000000001",
    title: "Synthetic stream 1",
    broadcaster_id: "9100000001",
    broadcaster_display_name: "user_001",
    duration_s: 360,
    created_at: "2026-11-12T18:00:00Z",
  },
  scorer: { kind: "mock", name: "mock", run_id: null },
  n_viewer_clips_total: 4,
  warnings: [],
  candidates: [
    {
      candidate_id: "c001",
      rank: 1,
      score: 3.42,
      start_s: 118,
      end_s: 148,
      source: "both",
      n_viewer_clips: 3,
      top_signals: ["chat_msg_rate_z", "audio_rms_max_z"],
    },
  ],
};

const MEDIA: CandidateMedia = {
  job_id: "job_1",
  candidate_id: "c001",
  video_id: "9000000001",
  preview: {
    status: "available",
    kind: "video_file",
    url: "/mock-media/preview.mp4",
    media_start_s: 0,
    media_end_s: 360,
    reason: null,
    message: null,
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

const HEALTH = {
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
};

/** The toolbar's "Top N · M ready". */
function findReady(count: number, timeout?: number) {
  return screen.findByText(
    new RegExp(`${count} ready`),
    {},
    timeout ? { timeout } : undefined,
  );
}

/** Open the toolbar's warnings popover and return its text. */
function openWarnings(): string {
  fireEvent.click(screen.getByRole("button", { name: /warnings?$/ }));
  return screen.getByRole("dialog", { name: "Warnings" }).textContent ?? "";
}

function makeExport(
  req: CreateExportRequest,
  overrides: Partial<Export> = {},
): Export {
  return {
    export_id: req.captions ? "exp_captioned" : "exp_plain",
    job_id: req.job_id,
    candidate_id: req.candidate_id,
    video_id: "9000000001",
    start_s: req.start_s,
    end_s: req.end_s,
    layout: req.layout,
    captions: req.captions,
    state: "done",
    progress: null,
    error: null,
    download_url: "/mock-media/clip.mp4",
    created_at: "2026-11-20T12:01:00Z",
    started_at: "2026-11-20T12:01:01Z",
    updated_at: "2026-11-20T12:01:02Z",
    finished_at: "2026-11-20T12:01:05Z",
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  startAt("/jobs/job_1/results");
  api.getJob.mockResolvedValue(makeJob());
  api.getJobStatuses.mockResolvedValue([makeSummary()]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ResultsScreen captions capability and fallback", () => {
  it("exports without captions and notes it behind the warnings icon when /health reports captions_available false", async () => {
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      job_runner: "pipeline",
      captions_available: false,
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: true,
    }));

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    // No banner: the note is behind the toolbar's warnings icon.
    expect(screen.queryByText(/uv sync --extra captions/)).toBeNull();
    expect(openWarnings()).toMatch(/uv sync --extra captions/);
    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.createExport).toHaveBeenCalledWith(
      expect.objectContaining({ candidate_id: "c001", captions: false }),
    );
  });

  it("exports with captions when /health reports captions_available true", async () => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: true,
    }));

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /warnings?$/ })).toBeNull();
    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.createExport).toHaveBeenCalledWith(
      expect.objectContaining({ candidate_id: "c001", captions: true }),
    );
  });

  it("doesn't request its clips again when the results page is opened a second time (#186)", async () => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: true,
    }));
    api.getExport.mockImplementation(async (exportId: string) =>
      makeExport(
        {
          job_id: "job_1",
          candidate_id: "c001",
          start_s: 118,
          end_s: 148,
          layout: "center_crop",
          captions: true,
        },
        { export_id: exportId },
      ),
    );

    render(<ResultsScreen />);
    expect(await findReady(1)).toBeTruthy();
    cleanup();
    render(<ResultsScreen />);
    expect(await findReady(1)).toBeTruthy();

    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.getExport).toHaveBeenCalledWith("exp_captioned");
  });

  it("falls back to uncaptioned export if a captioned export fails with captioning_failed", async () => {
    api.getHealth.mockRejectedValue(new Error("temporary health error"));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => {
      if (req.captions) {
        return {
          export: makeExport(req, {
            state: "failed",
            download_url: null,
            error: {
              code: "captioning_failed",
              message: "Captions couldn't be generated for this clip.",
              details: null,
            },
          }),
          created: true,
        };
      }
      return { export: makeExport(req), created: true };
    });

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(openWarnings()).toContain(
      "Captioning failed for some clips, so they were rendered without captions.",
    );
    expect(api.createExport).toHaveBeenCalledTimes(2);
    expect(api.createExport.mock.calls[0][0]).toMatchObject({ captions: true });
    expect(api.createExport.mock.calls[1][0]).toMatchObject({
      captions: false,
    });
  });

  it("preserves custom trim and layout from a remembered failed captioned export and keeps fallback local to the failed clip", async () => {
    window.localStorage.setItem(
      "autoclipper.exports.job_1",
      JSON.stringify({ c001: "exp_custom_failed" }),
    );
    const twoCandidates: AnalysisResult = {
      ...RESULT,
      candidates: [
        RESULT.candidates[0],
        {
          candidate_id: "c002",
          rank: 2,
          score: 2.8,
          start_s: 200,
          end_s: 230,
          source: "discovered",
          n_viewer_clips: 0,
          top_signals: ["audio_rms_max_z"],
        },
      ],
    };
    api.getHealth.mockResolvedValue({ ...HEALTH, job_runner: "pipeline" });
    api.getResult.mockResolvedValue(twoCandidates);
    api.getExport.mockResolvedValueOnce(
      makeExport(
        {
          job_id: "job_1",
          candidate_id: "c001",
          start_s: 112.5,
          end_s: 151.0,
          layout: "stacked",
          captions: true,
        },
        {
          export_id: "exp_custom_failed",
          state: "failed",
          download_url: null,
          error: {
            code: "captioning_failed",
            message: "Captions couldn't be generated for this clip.",
            details: null,
          },
        },
      ),
    );
    api.getCandidateMedia.mockImplementation(
      async (_jobId: string, candidateId: string) => ({
        ...MEDIA,
        candidate_id: candidateId,
        export: {
          ...MEDIA.export,
          layouts: ["center_crop", "stacked"],
        },
      }),
    );
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: true,
    }));

    render(<ResultsScreen />);

    expect(await findReady(2)).toBeTruthy();
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 112.5,
      end_s: 151.0,
      layout: "stacked",
      captions: false,
    });
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c002",
      start_s: 200,
      end_s: 230,
      layout: "center_crop",
      captions: true,
    });
  });

  it("initializes the highlights dialog from trims saved in the clip editor", async () => {
    rememberTrim("job_1", "c001", { start_s: 113, end_s: 148 });
    api.getHealth.mockResolvedValue({ ...HEALTH, job_runner: "pipeline" });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: true,
    }));
    api.createHighlights.mockResolvedValue({
      highlights: {
        highlights_id: "hl_1",
        job_id: "job_1",
        video_id: "9000000001",
        segments: [{ candidate_id: "c001", start_s: 113, end_s: 148 }],
        order: "chronological",
        captions: false,
        state: "done",
        progress: null,
        error: null,
        download_url: "/mock-media/highlights.mp4",
        duration_s: 35,
        created_at: "2026-11-20T12:02:00Z",
        started_at: "2026-11-20T12:02:01Z",
        updated_at: "2026-11-20T12:02:03Z",
        finished_at: "2026-11-20T12:02:03Z",
      },
      created: true,
    });

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
    // The dialog loads in its own chunk (#241), behind a loading frame (#254): wait for the
    // real dialog's content, not just a dialog. Loading the chunk can take over a second on a
    // busy machine, so allow longer than `findBy`'s default.
    await screen.findByRole("list", { name: "Play order" }, { timeout: 5000 });
    const startInput = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    expect(startInput.value).toBe("1:53");

    fireEvent.click(
      screen.getByRole("button", { name: "Make highlights video" }),
    );
    await screen.findByText(/The highlights video is ready/);
    expect(api.createHighlights).toHaveBeenCalledWith(
      expect.objectContaining({
        job_id: "job_1",
        segments: [{ candidate_id: "c001", start_s: 113, end_s: 148 }],
      }),
    );
  });

  it("does not revive an earlier remembered export trim in highlights after the user resets in the editor", async () => {
    window.localStorage.setItem(
      "autoclipper.exports.job_1",
      JSON.stringify({ c001: "exp_old_trim" }),
    );
    clearRememberedTrim("job_1", "c001", { recordReset: true });
    api.getHealth.mockResolvedValue({ ...HEALTH, job_runner: "pipeline" });
    api.getResult.mockResolvedValue(RESULT);
    api.getExport.mockResolvedValue(
      makeExport(
        {
          job_id: "job_1",
          candidate_id: "c001",
          start_s: 110,
          end_s: 148,
          layout: "center_crop",
          captions: true,
        },
        { export_id: "exp_old_trim" },
      ),
    );

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
    await screen.findByRole("list", { name: "Play order" });
    const startInput = screen.getByLabelText(
      "Start of moment #1",
    ) as HTMLInputElement;
    // Must stay at the original candidate start (118), not revive the old export's 110.
    expect(startInput.value).toBe("1:58");
  });
});

describe("ResultsScreen with exports queued when the analysis finished (#187)", () => {
  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
  });

  it("asks for exactly the export the server queued and shows it rendering", async () => {
    const queued: CreateExportRequest = {
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop",
      captions: true,
    };
    // The server returns its auto-queued render (200, created false), already running.
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        export_id: "exp_auto",
        state: "running",
        progress: {
          stage: "rendering",
          stage_index: 3,
          stage_count: 3,
          stage_fraction: null,
          message: "Rendering the clip",
        },
        download_url: null,
        finished_at: null,
      }),
      created: false,
    }));
    api.getExport.mockImplementation(async () =>
      makeExport(queued, { export_id: "exp_auto" }),
    );

    render(<ResultsScreen />);

    // Stage 3 of 3 and no estimate: two of three stages done.
    const pill = await screen.findByRole("progressbar", { name: "Rendering" });
    expect(pill.getAttribute("aria-valuetext")).toBe("Rendering 67%");
    // Field for field the request the server auto-queued, so it reuses that render.
    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.createExport).toHaveBeenCalledWith(queued);
    expect(await findReady(1)).toBeTruthy();
    expect(api.getExport).toHaveBeenCalledWith("exp_auto");
  });

  it("uses the server's estimate for a render when it has one", async () => {
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        state: "running",
        progress: {
          stage: "transcribing",
          stage_index: 2,
          stage_count: 3,
          stage_fraction: null,
          message: "Transcribing",
          overall_fraction: 0.4,
          eta_s: 12,
        },
        download_url: null,
        finished_at: null,
      }),
      created: false,
    }));
    api.getExport.mockImplementation(() => new Promise(() => undefined));
    api.getJobStatuses.mockResolvedValue([
      makeSummary({ thumbnail_url: "/thumb.jpg" }),
    ]);

    render(<ResultsScreen />);

    const pill = await screen.findByRole("progressbar", { name: "Rendering" });
    expect(pill.getAttribute("aria-valuetext")).toBe("Rendering 40%");
    // Not a live region on the grid: ten tiles would announce every poll.
    expect(pill.closest('[role="status"]')).toBeNull();
    // The VOD's thumbnail sits behind the pill until the clip is ready.
    const tile = screen.getByTestId("clip-tile");
    await vi.waitFor(() =>
      expect(tile.querySelectorAll('img[src="/thumb.jpg"]').length).toBe(2),
    );
  });

  it("says on a failed render's cover why it failed, when the server said", async () => {
    const failed = (message: string | null) =>
      api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
        export: makeExport(req, {
          state: "failed",
          download_url: null,
          error:
            message === null
              ? null
              : { code: "upstream_unavailable", message, details: null },
        }),
        created: false,
      }));
    failed("The VOD couldn't be fetched. Try again later.");
    render(<ResultsScreen />);
    const tile = await screen.findByTestId("clip-tile");
    const reason = await within(tile).findByTestId("clip-failure-reason");
    expect(reason.textContent).toBe(
      "The VOD couldn't be fetched. Try again later.",
    );
    expect(
      within(tile).getByRole("button", { name: "Try again rendering clip 1" }),
    ).toBeTruthy();
  });

  it("leaves a failed render's cover to its pill when the server gave no reason", async () => {
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        state: "failed",
        download_url: null,
        error: null,
      }),
      created: false,
    }));
    render(<ResultsScreen />);
    const plain = await screen.findByTestId("clip-tile");
    await within(plain).findByRole("button", {
      name: "Try again rendering clip 1",
    });
    expect(within(plain).queryByTestId("clip-failure-reason")).toBeNull();
  });
});

describe("ResultsScreen follows the job's automatic outputs (#268)", () => {
  const STACKED_MEDIA: CandidateMedia = {
    ...MEDIA,
    export: {
      ...MEDIA.export,
      layouts: ["center_crop", "stacked", "fit", "screenshare"],
    },
  };

  function jobWith(options: Partial<JobOptions>) {
    return makeJob({
      options: {
        range_start_s: null,
        range_end_s: null,
        clip_length: "auto",
        outputs: { clips: true, highlights: false },
        layout: null,
        caption_style: null,
        captions: null,
        ...options,
      },
    });
  }

  function highlightsVideo(
    overrides: Partial<HighlightsVideo> = {},
  ): HighlightsVideo {
    return {
      highlights_id: "hl_auto",
      job_id: "job_1",
      video_id: "9000000001",
      segments: [{ candidate_id: "c001", start_s: 118, end_s: 148 }],
      order: "chronological",
      captions: true,
      caption_style: "bold",
      state: "done",
      progress: null,
      error: null,
      download_url: "/mock-media/highlights.mp4",
      filename: "user_001_2026-11-12_highlights.mp4",
      duration_s: 30,
      created_at: "2026-11-20T12:00:01Z",
      started_at: "2026-11-20T12:00:05Z",
      updated_at: "2026-11-20T12:00:09Z",
      finished_at: "2026-11-20T12:00:09Z",
      ...overrides,
    };
  }

  beforeEach(() => {
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
      layouts: ["center_crop", "stacked", "fit", "screenshare"],
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(STACKED_MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: false,
    }));
  });

  it("asks for exactly the stacked, bold-captioned clip the server rendered", async () => {
    // What the server queued for a job with these options: the mock server stands in, and
    // tests/api/test_automatic_outputs.py checks the real one sends the same.
    resetMockStore();
    let now = Date.UTC(2026, 10, 20, 12, 0, 0);
    const server = createMockClient(() => now, 0, { autoExportTop: 10 });
    const { job } = await server.createJob({
      vod: "9000000001",
      layout: "stacked",
      caption_style: "bold",
    });
    now += 10 * MOCK_STEP_MS;
    const [made] = await server.getJobStatuses([job.job_id]);
    const rendered = await server.getExport(
      made.exports.find((r) => r.candidate_id === "c001")!.render_id,
    );
    api.getJob.mockResolvedValue(
      jobWith({ layout: "stacked", caption_style: "bold" }),
    );

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: rendered.candidate_id,
      start_s: rendered.start_s,
      end_s: rendered.end_s,
      layout: rendered.layout,
      captions: rendered.captions,
      caption_style: rendered.caption_style,
    });
    expect(rendered).toMatchObject({
      layout: "stacked",
      captions: true,
      caption_style: "bold",
    });
  });

  it("leaves captions and their style off when the job turned captions off", async () => {
    api.getJob.mockResolvedValue(
      jobWith({ layout: "fit", captions: false, caption_style: "bold" }),
    );

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "fit",
      captions: false,
    });
  });

  it("falls back like the server for a layout or style it no longer lists", async () => {
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      caption_styles: ["classic"],
      layouts: ["center_crop"],
    });
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.getJob.mockResolvedValue(
      jobWith({ layout: "configured_region", caption_style: "boxed" }),
    );

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop",
      captions: true,
    });
  });

  it("opens the highlights video the job made instead of making another", async () => {
    api.getJob.mockResolvedValue(
      jobWith({
        caption_style: "bold",
        outputs: { clips: true, highlights: true },
      }),
    );
    api.getJobStatuses.mockResolvedValue([
      makeSummary({
        highlights: [
          {
            render_id: "hl_auto",
            kind: "highlights",
            candidate_id: null,
            state: "done",
            file_available: true,
            download_url: "/mock-media/highlights.mp4",
            duration_s: 30,
            created_at: "2026-11-20T12:00:01Z",
            finished_at: "2026-11-20T12:00:09Z",
          },
        ],
      }),
    ]);
    api.getHighlights.mockResolvedValue(highlightsVideo());

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
    expect(
      await screen.findByText(
        /The highlights video is ready \(0:30 · captioned\)/,
      ),
    ).toBeTruthy();
    expect(api.getHighlights).toHaveBeenCalledWith("hl_auto");
    expect(api.createHighlights).not.toHaveBeenCalled();

    // A different video starts from the job's captions, so the same one would come back.
    fireEvent.click(
      screen.getByRole("button", { name: "Make a different one" }),
    );
    await screen.findByRole("list", { name: "Play order" });
    expect(
      screen
        .getByRole("switch", { name: "Burn in captions" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("asks again for a waiting automatic video, which moves it up the queue", async () => {
    api.getJob.mockResolvedValue(
      jobWith({
        caption_style: "bold",
        outputs: { clips: true, highlights: true },
      }),
    );
    api.getJobStatuses.mockResolvedValue([
      makeSummary({
        highlights: [
          {
            render_id: "hl_auto",
            kind: "highlights",
            candidate_id: null,
            state: "queued",
            file_available: false,
            download_url: null,
            duration_s: null,
            created_at: "2026-11-20T12:00:01Z",
            finished_at: null,
          },
        ],
      }),
    ]);
    const waiting = highlightsVideo({
      state: "queued",
      download_url: null,
      duration_s: null,
      started_at: null,
      finished_at: null,
    });
    api.getHighlights
      .mockResolvedValueOnce(waiting)
      .mockResolvedValue(highlightsVideo());
    api.createHighlights.mockResolvedValue({
      highlights: waiting,
      created: false,
    });

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Highlights video" }));
    expect(
      await screen.findByText(/The highlights video is ready/),
    ).toBeTruthy();
    const automatic: CreateHighlightsRequest = {
      job_id: "job_1",
      segments: [{ candidate_id: "c001", start_s: 118, end_s: 148 }],
      order: "chronological",
      captions: true,
      caption_style: "bold",
    };
    expect(api.createHighlights).toHaveBeenCalledTimes(1);
    expect(api.createHighlights).toHaveBeenCalledWith(automatic);
  });
});

describe("ResultsScreen for a job that made no clips (#268)", () => {
  const HIGHLIGHTS_ONLY = makeJob({
    options: {
      range_start_s: null,
      range_end_s: null,
      clip_length: "auto",
      outputs: { clips: false, highlights: true },
      layout: "stacked",
      caption_style: "bold",
      captions: null,
    },
  });
  const STACKED_MEDIA: CandidateMedia = {
    ...MEDIA,
    export: {
      ...MEDIA.export,
      layouts: ["center_crop", "stacked", "fit", "screenshare"],
    },
  };

  beforeEach(() => {
    api.getJob.mockResolvedValue(HIGHLIGHTS_ONLY);
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(STACKED_MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        state: "queued",
        download_url: null,
        finished_at: null,
      }),
      created: true,
    }));
    api.getExport.mockImplementation(() => new Promise(() => undefined));
  });

  it("asks for no clips, covers them with a frame from the preview, and renders one on request", async () => {
    poster.clipPoster.mockResolvedValueOnce("data:image/jpeg;base64,PREVIEW");

    render(<ResultsScreen />);

    const renderButton = await screen.findByRole("button", {
      name: "Render clip 1",
    });
    // The cover is a frame of the moment, 1.5 s in, from the preview video.
    await vi.waitFor(() =>
      expect(poster.clipPoster).toHaveBeenCalledWith(
        "/mock-media/preview.mp4",
        {
          atS: 119.5,
        },
      ),
    );
    const tile = screen.getByTestId("clip-tile");
    await vi.waitFor(() =>
      expect(
        tile.querySelector('img[src="data:image/jpeg;base64,PREVIEW"]'),
      ).not.toBeNull(),
    );
    expect(api.createExport).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Render clip 1 to download it" }),
    ).toBeTruthy();

    fireEvent.click(renderButton);

    // The job's own look, as the server would have rendered it automatically.
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "stacked",
      captions: true,
      caption_style: "bold",
    });
    expect(
      await screen.findByRole("button", {
        name: /^download clip 1 \(not ready yet\)$/i,
      }),
    ).toBeTruthy();
  });

  it("renders a clip when its Download is pressed", async () => {
    render(<ResultsScreen />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Render clip 1 to download it",
      }),
    );

    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
  });

  it("opens a linked clip without rendering it, and renders it from the pop-up", async () => {
    startAt("/jobs/job_1/results?clip=c001");

    render(<ResultsScreen />);

    const dialog = await screen.findByRole("dialog");
    const renderButton = await within(dialog).findByRole("button", {
      name: /render this clip/i,
    });
    expect(api.createExport).not.toHaveBeenCalled();

    fireEvent.click(renderButton);

    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    expect(
      within(dialog).queryByRole("button", { name: /render this clip/i }),
    ).toBeNull();
  });

  it("still shows a clip asked for before", async () => {
    window.localStorage.setItem(
      "autoclipper.exports.job_1",
      JSON.stringify({ c001: "exp_earlier" }),
    );
    api.getExport.mockResolvedValue(
      makeExport(
        {
          job_id: "job_1",
          candidate_id: "c001",
          start_s: 118,
          end_s: 148,
          layout: "stacked",
          captions: true,
          caption_style: "bold",
        },
        { export_id: "exp_earlier" },
      ),
    );

    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    expect(api.getExport).toHaveBeenCalledWith("exp_earlier");
    expect(api.createExport).not.toHaveBeenCalled();
  });

  it("says a clip can't be exported without offering to render it", async () => {
    api.getCandidateMedia.mockResolvedValue({
      ...MEDIA,
      export: {
        ...MEDIA.export,
        status: "unavailable",
        reason: "source_unavailable",
        message: "Export isn't available.",
        layouts: [],
      },
    });

    render(<ResultsScreen />);

    expect(await screen.findByText("No video")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Render clip 1" })).toBeNull();
  });

  it("stops polling a clip's preparing preview once a render is requested", async () => {
    api.getCandidateMedia.mockResolvedValue({
      ...STACKED_MEDIA,
      preview: {
        status: "preparing",
        kind: null,
        url: null,
        media_start_s: null,
        media_end_s: null,
        reason: null,
        message: "Fetching the video for this moment…",
      },
    });

    render(<ResultsScreen />);
    const renderButton = await screen.findByRole("button", {
      name: "Render clip 1",
    });
    await vi.waitFor(() =>
      expect(api.getCandidateMedia.mock.calls.length).toBeGreaterThan(1),
    );

    fireEvent.click(renderButton);
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    // Let the click's own media request, and any pending idle tick, settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    const before = api.getCandidateMedia.mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(
      api.getCandidateMedia.mock.calls.length - before,
    ).toBeLessThanOrEqual(1);
  });
});

describe("ResultsScreen shows why a finished clip fell back (#268)", () => {
  const NOTE =
    "The layout this analysis asked for isn't available on this server now, so this clip uses the default layout.";

  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        effective_layout: "center_crop",
        layout_note: NOTE,
      }),
      created: false,
    }));
  });

  it("in the warnings popover once, and in the clip's pop-up", async () => {
    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    const warnings = openWarnings();
    // No cause is guessed: the entry names the clip and gives the server's own note.
    expect(warnings).toContain(`Clip 1: ${NOTE}`);
    expect(warnings.split(NOTE)).toHaveLength(2);
    // The grid doesn't repeat it.
    expect(screen.queryByTestId("clip-layout-note")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^clip 1:/i }));
    const note = await screen.findByTestId("clip-layout-note");
    expect(note.textContent).toBe(NOTE);
    expect(note.closest('[role="dialog"]')).not.toBeNull();
  });

  it("says in plain words when no facecam was found", async () => {
    const FACECAM_NOTE =
      "No facecam found in this part of the stream, so this clip is a center crop.";
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        layout: "stacked",
        effective_layout: "center_crop",
        layout_note: FACECAM_NOTE,
      }),
      created: false,
    }));
    render(<ResultsScreen />);

    expect(await findReady(1)).toBeTruthy();
    const warnings = openWarnings();
    expect(warnings).toContain(
      "No facecam was found in clip 1, so it uses a center crop.",
    );
    expect(warnings).not.toContain("didn't render exactly");
  });

  it("not while the clip is still rendering", async () => {
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, {
        state: "running",
        download_url: null,
        finished_at: null,
        layout_note: null,
      }),
      created: false,
    }));
    api.getExport.mockImplementation(() => new Promise(() => undefined));

    render(<ResultsScreen />);

    await screen.findByRole("progressbar", { name: "Rendering" });
    expect(screen.queryByRole("button", { name: /warnings?$/ })).toBeNull();
  });
});

describe("ResultsScreen re-analyze", () => {
  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: false,
    }));
  });

  /** The header's "Re-analyze" (one click, on the page): the confirm dialog. */
  function openReanalyze() {
    fireEvent.click(screen.getByRole("button", { name: "Re-analyze" }));
    return screen.getByRole("dialog", { name: "Analyze this video again?" });
  }

  it("starts a fresh analysis after a confirm and opens its results", async () => {
    api.reanalyzeJob.mockResolvedValue({
      job: { job_id: "job_new", state: "queued" },
      created: true,
    });
    render(<ResultsScreen />);
    await findReady(1);

    // Cancel leaves everything as it was.
    fireEvent.click(
      within(openReanalyze()).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.reanalyzeJob).not.toHaveBeenCalled();

    fireEvent.click(
      within(openReanalyze()).getByRole("button", { name: "Re-analyze" }),
    );

    await vi.waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/jobs/job_new/results"),
    );
    expect(api.reanalyzeJob).toHaveBeenCalledTimes(1);
    expect(api.reanalyzeJob).toHaveBeenCalledWith("job_1");
  });

  it("shows the server's message when the new analysis can't start", async () => {
    const { ApiRequestError } = await import("@/lib/api/errors");
    api.reanalyzeJob.mockRejectedValue(
      new ApiRequestError(422, {
        code: "invalid_video_path",
        message: "That video file can't be opened.",
        details: null,
      }),
    );
    render(<ResultsScreen />);
    await findReady(1);

    fireEvent.click(
      within(openReanalyze()).getByRole("button", { name: "Re-analyze" }),
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      "That video file can't be opened.",
    );
    expect(router.push).not.toHaveBeenCalled();
  });

  it("says plainly when these are an earlier analysis's clips, with Re-analyze first", async () => {
    startAt("/jobs/job_1/results?reused=1&clip=c001");
    api.reanalyzeJob.mockResolvedValue({
      job: { job_id: "job_new", state: "queued" },
      created: true,
    });
    render(<ResultsScreen />);
    await findReady(1);
    // The pop-up from `?clip=` is open too; close it first.
    fireEvent.keyDown(window, { key: "Escape" });

    const note = screen.getByTestId("reused-note");
    expect(note.textContent).toContain(
      "These are the clips from your earlier analysis of this VOD.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    // Re-analyze becomes the page's main button.
    const reanalyze = screen.getByRole("button", { name: "Re-analyze" });
    expect(reanalyze.className).toContain("bg-primary");
    fireEvent.click(reanalyze);
    const confirm = screen.getByRole("dialog", {
      name: "Analyze this video again?",
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(note).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("reused-note")).toBeNull();
    expect(window.location.search).toBe("");
    // Re-analyze stays on the page, as a quieter button.
    expect(
      screen.getByRole("button", { name: "Re-analyze" }).className,
    ).not.toContain("bg-primary");
  });

  it("shows no note without ?reused=1", async () => {
    render(<ResultsScreen />);
    await findReady(1);
    expect(screen.queryByTestId("reused-note")).toBeNull();
    expect(screen.getByRole("button", { name: "Re-analyze" })).toBeTruthy();
  });

  it("names the VOD once, with its channel and the VOD on Twitch", async () => {
    api.getJobStatuses.mockResolvedValue([
      makeSummary({ broadcaster_login: "user_001", thumbnail_url: "/t.jpg" }),
    ]);
    const slot = renderWithTopBar();
    await findReady(1);

    // The title appears once: the page's heading, not the top bar.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Synthetic stream 1",
    );
    expect(screen.getAllByText("Synthetic stream 1")).toHaveLength(1);
    expect(slot.textContent).toBe("Library");
    expect(
      within(slot).getByRole("link", { name: "Library" }).getAttribute("href"),
    ).toBe("/library?highlight=job_1");

    const twitch = screen.getByRole("link", {
      name: "Watch the VOD on Twitch",
    });
    expect(twitch.getAttribute("href")).toBe(
      "https://www.twitch.tv/videos/9000000001",
    );
    expect(twitch.getAttribute("target")).toBe("_blank");
    expect(
      screen
        .getByRole("link", { name: "user_001's analyses in the Library" })
        .getAttribute("href"),
    ).toBe("/library?channel=user_001");
    // The VOD's length is on its thumbnail, once, and in words for screen readers (the
    // thumbnail is hidden from them).
    expect(screen.getByTestId("results-thumbnail").textContent).toContain(
      "6:00",
    );
    expect(screen.getByText("6:00 long").className).toContain("sr-only");
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    await act(async () => undefined);
  });

  it("names the channel without a link when its login isn't known", async () => {
    // The Library's ?channel= takes a login; a broadcaster ID would list nothing.
    render(<ResultsScreen />);
    await findReady(1);
    expect(screen.getByText("user_001")).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: /analyses in the Library/ }),
    ).toBeNull();
  });
});

const THREE: AnalysisResult = {
  ...RESULT,
  candidates: [
    {
      ...RESULT.candidates[0],
      title: "Loud audio & laughing chat",
      reason: "Chat jumped to 6× its usual rate",
      signal_details: [
        { kind: "chat_rate", label: "Chat rate", detail: "6× usual (z=3.4)" },
      ],
      signal_strength: { chat_z: 3.4, audio_z: 2.6 },
      display_score: 75,
      grades: {
        chat: { grade: "A", note: "Chat was far busier than usual" },
        audio: {
          grade: "B",
          note: "Clearly louder than usual for this stream",
        },
        viewer_clips: { grade: "B", note: "A few viewers clipped this moment" },
      },
    },
    {
      candidate_id: "c002",
      rank: 2,
      score: 2.87,
      start_s: 251.5,
      end_s: 276.5,
      source: "discovered",
      n_viewer_clips: 0,
      top_signals: ["audio_rms_max_z"],
      title: "Loud audio spike",
      display_score: 58,
      grades: {
        chat: {
          grade: null,
          note: "Chat wasn't measured here, so the score leaves it out",
        },
        audio: {
          grade: "B",
          note: "Clearly louder than usual for this stream",
        },
        viewer_clips: {
          grade: "D",
          note: "Viewers clipped other moments of this stream, but not this one",
        },
      },
    },
    {
      candidate_id: "c003",
      rank: 3,
      score: 1.05,
      start_s: 40,
      end_s: 62,
      source: "viewer_clips",
      n_viewer_clips: 1,
      top_signals: [],
      title: "Viewer-clipped moment",
      display_score: 41,
      grades: {
        chat: { grade: "D", note: "Chat stayed near its usual pace" },
        audio: { grade: "D", note: "About as loud as usual" },
        viewer_clips: { grade: "C", note: "One viewer clipped this moment" },
      },
    },
  ],
};

describe("ResultsScreen views and the clip pop-up", () => {
  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(THREE);
    api.getCandidateMedia.mockImplementation(
      async (_job: string, candidateId: string) => ({
        ...MEDIA,
        candidate_id: candidateId,
      }),
    );
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req, { export_id: `exp_${req.candidate_id}` }),
      created: false,
    }));
    // A second visit asks for the remembered exports by ID.
    api.getExport.mockImplementation(async (exportId: string) => {
      const candidate = THREE.candidates.find(
        (c) => `exp_${c.candidate_id}` === exportId,
      )!;
      return makeExport(
        {
          job_id: "job_1",
          candidate_id: candidate.candidate_id,
          start_s: candidate.start_s,
          end_s: candidate.end_s,
          layout: "center_crop",
          captions: true,
        },
        { export_id: exportId },
      );
    });
  });

  it("shows and exports only the job's resolved clip count", async () => {
    api.getResult.mockResolvedValue({ ...THREE, clip_count: 2 });
    render(<ResultsScreen />);
    await findReady(2);

    expect(screen.getAllByTestId("clip-tile")).toHaveLength(2);
    expect(api.createExport).toHaveBeenCalledTimes(2);
    expect(
      api.createExport.mock.calls.map(
        ([req]) => (req as CreateExportRequest).candidate_id,
      ),
    ).toEqual(["c001", "c002"]);
  });

  it("uses the job's latest chosen clip count over the result's resolved count", async () => {
    const options: JobOptions = {
      range_start_s: null,
      range_end_s: null,
      clip_length: "auto",
      clip_count: 1,
      outputs: { clips: true, highlights: false },
      layout: null,
      caption_style: null,
      captions: null,
    };
    api.getJob.mockResolvedValue(makeJob({ options }));
    api.getResult.mockResolvedValue({ ...THREE, clip_count: 2 });
    render(<ResultsScreen />);
    await findReady(1);

    expect(screen.getAllByTestId("clip-tile")).toHaveLength(1);
    expect(api.createExport).toHaveBeenCalledTimes(1);
    expect(api.createExport).toHaveBeenCalledWith(
      expect.objectContaining({ candidate_id: "c001" }),
    );
  });

  it("shows a grid with each score in its cover's corner and the rank before the title", async () => {
    render(<ResultsScreen />);
    await findReady(3);

    const tiles = screen.getAllByTestId("clip-tile");
    expect(tiles).toHaveLength(3);
    // The rank, before the title: the ring's score can disagree with the order.
    expect(tiles[0].textContent).toContain("#1Clip 1:");
    expect(tiles[0].textContent).not.toContain("Top pick");
    // The score is a ring over the cover, ahead of the title. It lets clicks through to the
    // tile, so a click on it opens the clip like the rest of the cover.
    const ring = within(tiles[0]).getByTestId("score-ring");
    expect(ring.textContent).toContain("Score 75");
    expect(ring.closest(".pointer-events-none")).not.toBeNull();
    // Every class name resolved (a style that failed to load would read "undefined").
    expect(document.querySelector('[class*="undefined"]')).toBeNull();
    expect(
      ring.compareDocumentPosition(
        within(tiles[0]).getByRole("button", { name: /^clip 1:/i }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Each moment's own fixed-scale score from the pipeline (#303), not scaled within the result.
    expect(tiles[0].textContent).toContain("Score 75");
    expect(tiles[1].textContent).toContain("Score 58");
    expect(tiles[2].textContent).toContain("Score 41");
    expect(tiles[1].textContent).toContain("#2Clip 2:");
    expect(
      screen.getAllByRole("link", { name: /^edit clip \d$/i }),
    ).toHaveLength(3);
    expect(
      screen
        .getByRole("link", { name: "Download clip 1" })
        .getAttribute("href"),
    ).toBe("/mock-media/clip.mp4");
  });

  it("opens a clip in the pop-up, steps with the arrow keys and closes with Escape", async () => {
    render(<ResultsScreen />);
    await findReady(3);
    const entries = window.history.length;

    fireEvent.click(screen.getByRole("button", { name: /^Clip 2:/ }));
    let dialog = await screen.findByRole("dialog", {
      name: /Loud audio spike/,
    });
    expect(window.location.search).toBe("?clip=c002");
    expect(within(dialog).getByText("Clip 2 of 3")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowDown" });
    await screen.findByRole("dialog", { name: /Viewer-clipped/ });
    expect(window.location.search).toBe("?clip=c003");
    // The last clip: Down does nothing more.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(window.location.search).toBe("?clip=c003");

    fireEvent.keyDown(window, { key: "ArrowUp" });
    await screen.findByRole("dialog", { name: /Loud audio spike/ });
    fireEvent.keyDown(window, { key: "ArrowUp" });
    dialog = await screen.findByRole("dialog", { name: /laughing chat/ });
    expect(window.location.search).toBe("?clip=c001");
    // The first clip: "Previous" stays focusable but does nothing.
    const previous = within(dialog).getByRole("button", {
      name: "Previous clip",
    });
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(previous);
    expect(window.location.search).toBe("?clip=c001");
    fireEvent.click(within(dialog).getByRole("button", { name: "Next clip" }));
    await screen.findByRole("dialog", { name: /Loud audio spike/ });
    // Opening added one history entry; stepping replaced it.
    expect(window.history.length).toBe(entries + 1);

    // Escape goes back over that entry.
    fireEvent.keyDown(window, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.search).toBe("");
  });

  it("shows a clip in one card: title linking to the moment, all three grades, labeled actions", async () => {
    render(<ResultsScreen />);
    await findReady(3);

    fireEvent.click(screen.getByRole("button", { name: /^Clip 2:/ }));
    const dialog = await screen.findByRole("dialog", {
      name: /Loud audio spike/,
    });
    // Named by the title alone.
    expect(screen.getByRole("dialog", { name: "Loud audio spike" })).toBe(
      dialog,
    );
    // The title links to the moment on Twitch; there's no separate timestamp row.
    const title = within(dialog).getByRole("link", {
      name: "Loud audio spike",
    });
    expect(title.getAttribute("href")).toBe(
      "https://www.twitch.tv/videos/9000000001?t=4m11s",
    );
    expect(
      document.getElementById(title.getAttribute("aria-describedby")!)
        ?.textContent,
    ).toBe("Watch on Twitch from 4:11");
    expect(dialog.textContent).not.toMatch(/\d+:\d\d–\d+:\d\d/);
    // Chat, Audio and Viewer clips, always: one without a grade says why.
    const grades = within(dialog).getByRole("list", { name: "Grades" });
    expect(within(grades).getAllByRole("listitem")).toHaveLength(3);
    expect(grades.textContent).toContain("Viewer clips:");
    expect(grades.textContent).toContain("not available");
    expect(grades.textContent).toContain("Chat wasn't measured here");
    expect(grades.textContent).toContain(
      "Viewers clipped other moments of this stream, but not this one",
    );
    // Download, Share and "Edit clip" say what they do (names as on the icon buttons).
    const actions = within(dialog).getByRole("group", { name: "Clip actions" });
    expect(actions.textContent).toContain("Edit clip");
    // Tab from Details goes on to Download: the focus trap lets it through instead of
    // jumping back to the first control.
    const details = within(dialog).getByText("Details");
    details.focus();
    const order = focusableWithin(dialog);
    expect(order[order.indexOf(details) + 1]).toBe(
      within(actions).getByRole("link", { name: "Download clip 2" }),
    );
    expect(fireEvent.keyDown(details, { key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(details);
    expect(dialog.querySelector('[class*="undefined"]')).toBeNull();
    expect(
      within(actions).getByRole("link", { name: "Download clip 2" }),
    ).toBeTruthy();
    expect(
      within(actions).getByRole("button", { name: "Share clip 2" }),
    ).toBeTruthy();
    expect(
      within(actions).getByRole("link", { name: "Edit clip 2" }),
    ).toBeTruthy();
  });

  it("puts the raw statistics behind Details, without repeating a grade's note", async () => {
    startAt("/jobs/job_1/results?clip=c001");
    api.getResult.mockResolvedValue({
      ...THREE,
      candidates: [
        {
          ...THREE.candidates[0],
          signal_details: [
            {
              kind: "chat_rate",
              label: "Chat rate",
              detail: "6× usual (z=3.4)",
            },
            {
              kind: "chat_laugh",
              label: "Chat reaction",
              detail: "High laugh-reaction activity",
            },
          ],
        },
        ...THREE.candidates.slice(1),
      ],
    });
    render(<ResultsScreen />);
    const dialog = await screen.findByRole("dialog", { name: /laughing/ });
    const details = within(dialog).getByText("Details").closest("details")!;
    expect(details.open).toBe(false);
    const signals = within(details).getByRole("list", { name: "Signals" });
    // The grades' notes are plain words (#303), so the chat rate's numbers are in Details, once.
    expect(signals.textContent).toContain("High laugh-reaction activity");
    expect(signals.textContent).toContain("6× usual");
    expect(dialog.textContent?.match(/6× usual/g)).toHaveLength(1);
  });

  it("closes the pop-up with the browser's Back, staying on the results", async () => {
    render(<ResultsScreen />);
    await findReady(3);

    fireEvent.click(screen.getByRole("button", { name: /^Clip 1:/ }));
    await screen.findByRole("dialog", { name: /laughing chat/ });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await screen.findByRole("dialog", { name: /Loud audio spike/ });

    act(() => window.history.back());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.pathname).toBe("/jobs/job_1/results");
    expect(window.location.search).toBe("");
    expect(screen.getAllByTestId("clip-tile")).toHaveLength(3);
  });

  it("goes back only once when ✕ is pressed twice", async () => {
    render(<ResultsScreen />);
    await findReady(3);
    fireEvent.click(screen.getByRole("button", { name: /^Clip 1:/ }));
    const dialog = await screen.findByRole("dialog", { name: /laughing chat/ });
    const back = vi.spyOn(window.history, "back");

    const close = within(dialog).getByRole("button", { name: "Close" });
    fireEvent.click(close);
    fireEvent.click(close);
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
  });

  it("renders a clip past the top 10 when it's linked, but only on request while stepping", async () => {
    const twelve: AnalysisResult = {
      ...THREE,
      candidates: Array.from({ length: 12 }, (_, index) => ({
        ...THREE.candidates[1],
        candidate_id: `m${String(index + 1).padStart(2, "0")}`,
        rank: index + 1,
        score: 12 - index,
        start_s: 20 * index,
        end_s: 20 * index + 15,
        title: `Moment ${index + 1}`,
      })),
    };
    api.getResult.mockResolvedValue(twelve);
    api.getExport.mockImplementation(() => new Promise(() => undefined));
    const requested = () =>
      api.createExport.mock.calls.map(
        ([req]) => (req as CreateExportRequest).candidate_id,
      );

    startAt("/jobs/job_1/results?clip=m11");
    render(<ResultsScreen />);
    const dialog = await screen.findByRole("dialog", { name: /Moment 11/ });
    // The linked clip renders, along with the top 10.
    await vi.waitFor(() => expect(requested()).toContain("m11"));
    expect(requested()).toHaveLength(11);

    // Stepping on to the 12th doesn't start a render; the player offers one.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await screen.findByRole("dialog", { name: /Moment 12/ });
    const render12 = await within(dialog).findByRole("button", {
      name: /render this clip/i,
    });
    expect(requested()).not.toContain("m12");

    fireEvent.click(render12);
    await vi.waitFor(() => expect(requested()).toContain("m12"));
    expect(
      within(dialog).queryByRole("button", { name: /render this clip/i }),
    ).toBeNull();
  });

  it("keeps stepping through every moment after going back up into the top 10", async () => {
    const twelve: AnalysisResult = {
      ...THREE,
      candidates: Array.from({ length: 12 }, (_, index) => ({
        ...THREE.candidates[1],
        candidate_id: `m${String(index + 1).padStart(2, "0")}`,
        rank: index + 1,
        score: 12 - index,
        start_s: 20 * index,
        end_s: 20 * index + 15,
        title: `Moment ${index + 1}`,
      })),
    };
    api.getResult.mockResolvedValue(twelve);
    api.getExport.mockImplementation(() => new Promise(() => undefined));

    startAt("/jobs/job_1/results?clip=m11");
    render(<ResultsScreen />);
    // Query the dialog again after each step: it may re-render as a new element.
    let dialog = await screen.findByRole("dialog", { name: /Moment 11/ });
    expect(await within(dialog).findByText("Clip 11 of 12")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowUp" });
    dialog = await screen.findByRole("dialog", { name: /Moment 10/ });
    expect(await within(dialog).findByText("Clip 10 of 12")).toBeTruthy();

    fireEvent.keyDown(window, { key: "ArrowDown" });
    await screen.findByRole("dialog", { name: /Moment 11/ });
    await vi.waitFor(() => expect(window.location.search).toBe("?clip=m11"));
  });

  it("opens the clip named in the URL, so a link or a reload shows it", async () => {
    startAt("/jobs/job_1/results?clip=c003");
    render(<ResultsScreen />);
    const dialog = await screen.findByRole("dialog", {
      name: /Viewer-clipped/,
    });
    expect(within(dialog).getByText("Clip 3 of 3")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    // Closing lands a moment later (it updates the URL first).
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.search).toBe("");
  });

  it("ignores an unknown clip in the URL", async () => {
    startAt("/jobs/job_1/results?clip=nope");
    render(<ResultsScreen />);
    await findReady(3);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows no score for a moment that has none, never a made-up one (#303)", async () => {
    // c002: graded by the pipeline but nothing could be scored; c003: saved before the fields
    // and before signal_strength, so no honest score exists.
    const [first, second, third] = THREE.candidates;
    const unmeasured = { ...second, display_score: undefined };
    const older = { ...third, display_score: undefined, grades: undefined };
    api.getResult.mockResolvedValue({
      ...THREE,
      candidates: [first, unmeasured, older],
    });
    render(<ResultsScreen />);
    await findReady(3);

    const tiles = screen.getAllByTestId("clip-tile");
    expect(within(tiles[0]).getByTestId("score-ring").textContent).toContain(
      "Score 75",
    );
    for (const tile of tiles.slice(1)) {
      expect(within(tile).queryByTestId("score-ring")).toBeNull();
      expect(tile.textContent).not.toContain("Score");
    }

    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    const rows = screen.getAllByTestId("clip-row");
    expect(within(rows[0]).getByTestId("score-ring")).toBeTruthy();
    for (const row of rows.slice(1)) {
      expect(within(row).queryByTestId("score-ring")).toBeNull();
      expect(row.textContent).not.toMatch(/Score \d/);
    }
    // The old moment's grades say why chat and audio aren't graded.
    expect(
      within(rows[2]).getByRole("list", { name: "Grades" }).textContent,
    ).toContain("This result was saved before chat was graded");
  });

  it("leaves the score out of the pop-up of a moment that has none (#303)", async () => {
    startAt("/jobs/job_1/results?clip=c003");
    const older = {
      ...THREE.candidates[2],
      display_score: undefined,
      grades: undefined,
    };
    api.getResult.mockResolvedValue({
      ...THREE,
      candidates: [THREE.candidates[0], THREE.candidates[1], older],
    });
    render(<ResultsScreen />);
    const dialog = await screen.findByRole("dialog", {
      name: /Viewer-clipped/,
    });
    expect(within(dialog).queryByTestId("score-ring")).toBeNull();
    expect(dialog.textContent).not.toMatch(/Score \d/);
    const grades = within(dialog).getByRole("list", { name: "Grades" });
    expect(within(grades).getAllByRole("listitem")).toHaveLength(3);
    expect(grades.textContent).toContain("One viewer clipped this moment");
  });

  it("shows the list with grades and a Twitch link, and remembers the view", async () => {
    render(<ResultsScreen />);
    await findReady(3);

    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    const rows = screen.getAllByTestId("clip-row");
    expect(rows).toHaveLength(3);
    const grades = within(rows[0]).getByRole("list", { name: "Grades" });
    expect(grades.textContent).toContain(
      "AChat: Chat was far busier than usual",
    );
    expect(grades.textContent).toContain("BAudio");
    expect(within(rows[0]).getByTestId("score-ring").textContent).toContain(
      "Score 75",
    );
    expect(
      within(rows[0])
        .getByRole("link", { name: "Loud audio & laughing chat" })
        .getAttribute("href"),
    ).toBe("https://www.twitch.tv/videos/9000000001?t=1m58s");
    expect(window.localStorage.getItem("autoclipper.results-view")).toBe(
      "list",
    );

    cleanup();
    render(<ResultsScreen />);
    await findReady(3);
    expect(screen.getAllByTestId("clip-row")).toHaveLength(3);
  });

  it("opens on the grid, not the timeline, even after the timeline was picked", async () => {
    window.localStorage.setItem("autoclipper.results-view", "timeline");
    render(<ResultsScreen />);
    await findReady(3);
    expect(
      screen.getByRole("radio", { name: "Grid" }).getAttribute("aria-checked"),
    ).toBe("true");
    // The stale value is dropped.
    expect(window.localStorage.getItem("autoclipper.results-view")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    fireEvent.click(screen.getByRole("radio", { name: "Timeline" }));
    // Picking the timeline isn't remembered: the next visit opens on the list.
    expect(window.localStorage.getItem("autoclipper.results-view")).toBe(
      "list",
    );
    await act(async () => undefined);
  });

  it("puts warnings behind an icon with a count, never a banner", async () => {
    api.getResult.mockResolvedValue({
      ...THREE,
      warnings: [
        {
          code: "chat_missing",
          message: "Chat replay isn't available for this VOD.",
        },
      ],
    });
    render(<ResultsScreen />);
    await findReady(3);

    expect(
      screen.queryByText("Chat replay isn't available for this VOD."),
    ).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "1 warning" })).toBeTruthy();
    expect(openWarnings()).toContain(
      "Chat replay isn't available for this VOD.",
    );
  });

  it("shows an empty state when nothing was ranked", async () => {
    api.getResult.mockResolvedValue({ ...THREE, candidates: [] });
    render(<ResultsScreen />);
    expect(await screen.findByText("No moments stood out")).toBeTruthy();
    expect(screen.getByText("No moments")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Grid" })).toBeNull();
  });
});

describe("ResultsScreen while the analysis runs", () => {
  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: false,
    }));
  });

  it("shows the steps of the running analysis, then the clips", async () => {
    const running = makeJob({
      state: "running",
      finished_at: null,
      progress: {
        stage: "downloading_audio",
        stage_index: 4,
        stage_count: 6,
        stage_fraction: 0.4,
        message: "Downloading audio",
        overall_fraction: 0.56,
        eta_s: 240,
      },
    });
    // Running until the test says otherwise, so the polls can't race the checks.
    let finished = false;
    api.getJob.mockImplementation(async () => (finished ? makeJob() : running));
    api.getJobStatuses.mockResolvedValue([
      makeSummary({ state: "running", thumbnail_url: "/thumb.jpg" }),
    ]);
    render(<ResultsScreen />);

    const bar = await screen.findByRole("progressbar", {
      name: "Audio progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    expect(screen.getByTestId("job-step").textContent).toBe(
      "Downloading the stream's audio",
    );
    expect(screen.getByTestId("job-estimate").textContent).toBe(
      "About 4 min left",
    );
    expect(
      screen.getByRole("list", { name: "Analysis steps" }).children,
    ).toHaveLength(5);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Synthetic stream 1",
    );
    expect(api.getResult).not.toHaveBeenCalled();

    // The next poll finds it done: the clips fill in.
    finished = true;
    expect(await findReady(1)).toBeTruthy();
    expect(screen.queryByTestId("job-step")).toBeNull();
  });

  it("shows the place in line while queued", async () => {
    api.getJob.mockResolvedValue(
      makeJob({
        state: "queued",
        started_at: null,
        finished_at: null,
        queue_position: 2,
      }),
    );
    render(<ResultsScreen />);
    // By its test ID: the hidden announcer says the same words.
    expect((await screen.findByTestId("job-step")).textContent).toBe(
      "Queued · 2nd in line",
    );
  });

  it("shows a sliding bar and no estimate when the server has neither", async () => {
    api.getJob.mockResolvedValue(
      makeJob({
        state: "running",
        finished_at: null,
        progress: {
          stage: "downloading_chat",
          stage_index: 3,
          stage_count: 6,
          stage_fraction: null,
          message: "Downloading chat replay",
          overall_fraction: null,
          eta_s: null,
        },
      }),
    );
    render(<ResultsScreen />);
    const bar = await screen.findByRole("progressbar", {
      name: "Chat progress",
    });
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(screen.queryByTestId("job-estimate")).toBeNull();
  });

  it("shows a failed analysis quietly, with where it stopped and Try again first when it may help", async () => {
    api.getJob.mockResolvedValue(
      makeJob({
        state: "failed",
        progress: {
          stage: "downloading_audio",
          stage_index: 4,
          stage_count: 6,
          stage_fraction: null,
          message: "Downloading audio",
          overall_fraction: null,
          eta_s: null,
        },
        error: {
          code: "upstream_unavailable",
          message: "Twitch kept failing. Try again later.",
          details: null,
        },
      }),
    );
    api.reanalyzeJob.mockResolvedValue({
      job: { job_id: "job_new", state: "queued" },
      created: true,
    });
    render(<ResultsScreen />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Twitch kept failing.");
    expect(within(alert).getByRole("heading").textContent).toBe(
      "The analysis stopped at the Audio step",
    );
    // The actions sit beside the alert, not in it.
    const block = screen.getByRole("region", {
      name: "The analysis stopped at the Audio step",
    });
    const tryAgain = within(block).getByRole("button", { name: "Try again" });
    expect(tryAgain.className).toContain("bg-primary");
    expect(
      within(block).getByRole("link", { name: "Analyze another VOD" })
        .className,
    ).not.toContain("bg-primary");
    fireEvent.click(tryAgain);
    await vi.waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/jobs/job_new/results"),
    );
    expect(api.reanalyzeJob).toHaveBeenCalledWith("job_1");
  });

  it("leads with another VOD when trying again won't help", async () => {
    api.getJob.mockResolvedValue(
      makeJob({
        state: "failed",
        error: {
          code: "vod_unavailable",
          message: "This VOD isn't available on Twitch.",
          details: null,
        },
      }),
    );
    render(<ResultsScreen />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This VOD isn't available on Twitch.");
    // It never started, so there's no step to name.
    expect(alert.textContent).not.toContain("Stopped");
    const block = screen.getByRole("region", { name: "The analysis stopped" });
    const another = within(block).getByRole("link", {
      name: "Analyze another VOD",
    });
    const tryAgain = within(block).getByRole("button", { name: "Try again" });
    expect(another.className).toContain("bg-primary");
    expect(tryAgain.className).not.toContain("bg-primary");
    // The main action comes first.
    expect(
      another.compareDocumentPosition(tryAgain) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("says only what's known when the analysis doesn't exist", async () => {
    const { ApiRequestError } = await import("@/lib/api/errors");
    api.getJob.mockRejectedValue(
      new ApiRequestError(404, {
        code: "job_not_found",
        message:
          "This analysis no longer exists. The server may have restarted.",
        details: null,
      }),
    );
    const slot = renderWithTopBar();
    expect(
      await screen.findByRole("heading", { name: "Analysis not found" }),
    ).toBeTruthy();
    const main = document.body.textContent ?? "";
    expect(main).toContain(
      "There's no analysis job_1 in your Library: it may have been deleted, or the link is wrong.",
    );
    expect(main).not.toContain("restarted");
    // The same quiet style as a failed analysis: no card.
    expect(document.querySelector(".rounded-large")).toBeNull();
    expect(screen.getByRole("link", { name: "Open the Library" })).toBeTruthy();
    expect(slot.textContent).toBe("Library");
    expect(
      within(slot).getByRole("link", { name: "Library" }).getAttribute("href"),
    ).toBe("/library");
    await act(async () => undefined);
  });

  it("uses copy that is true in the Re-analyze dialog when the result file is missing", async () => {
    const { ApiRequestError } = await import("@/lib/api/errors");
    api.getJob.mockResolvedValue(makeJob({ state: "done" }));
    api.getJobStatuses.mockResolvedValue([
      makeSummary({ state: "done", result_available: false }),
    ]);
    api.getResult.mockRejectedValue(
      new ApiRequestError(404, {
        code: "result_file_missing",
        message:
          "The saved result for this analysis is missing from disk. Analyze the VOD again.",
        details: null,
      }),
    );
    render(<ResultsScreen />);

    expect(
      await screen.findByRole("heading", { name: "Result missing" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Re-analyze" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Analyze this video again?",
    });
    const text = dialog.textContent ?? "";
    expect(text).not.toMatch(/stay on disk/i);
    expect(text).toContain("This analyzes the video again.");
  });

  it("names the VOD in the page only, with the top bar leading back to the Library", async () => {
    api.getJob.mockResolvedValue(
      makeJob({
        state: "failed",
        video_id: "9000000004",
        error: {
          code: "vod_unavailable",
          message: "This VOD isn't available on Twitch.",
          details: null,
        },
      }),
    );
    api.getJobStatuses.mockResolvedValue([
      makeSummary({ state: "failed", title: null, video_id: "9000000004" }),
    ]);
    const slot = renderWithTopBar();
    expect(
      await screen.findByRole("heading", { level: 1, name: "VOD 9000000004" }),
    ).toBeTruthy();
    expect(slot.textContent).toBe("Library");
    await act(async () => undefined);
  });
});

/** Render the results with the shell's top bar slot, which the breadcrumb fills. */
function renderWithTopBar(): HTMLElement {
  const slot = document.createElement("div");
  document.body.append(slot);
  render(
    <TopBarSlotContext.Provider value={slot}>
      <ResultsScreen />
    </TopBarSlotContext.Provider>,
  );
  return slot;
}

describe("ResultsScreen with the server down", () => {
  beforeEach(() => {
    api.getHealth.mockResolvedValue(HEALTH);
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(MEDIA);
    api.createExport.mockImplementation(async (req: CreateExportRequest) => ({
      export: makeExport(req),
      created: false,
    }));
  });

  it("says so after the first failed request, then recovers by itself", async () => {
    let up = false;
    api.getJob.mockImplementation(async () => {
      if (!up) throw new TypeError("Failed to fetch");
      return makeJob();
    });
    render(<ResultsScreen />);

    // At once, not after a minute of retries behind a skeleton.
    const heading = await screen.findByRole(
      "heading",
      { name: "Couldn't load the results" },
      { timeout: 500 },
    );
    expect(heading).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Can't reach the server. Check that AutoClipper is running, then try again.",
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Loading the results…")).toBeNull();
    expect(api.getJob).toHaveBeenCalledTimes(1);

    // The server comes back: the next retry (2 s later) shows the results.
    up = true;
    await findReady(1, 4000);
    expect(screen.queryByText("Couldn't load the results")).toBeNull();
  });

  it("tries again at once from the button", async () => {
    let up = false;
    api.getJob.mockImplementation(async () => {
      if (!up) throw new TypeError("Failed to fetch");
      return makeJob();
    });
    render(<ResultsScreen />);
    await screen.findByRole("heading", { name: "Couldn't load the results" });
    up = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await findReady(1, 1000);
  });

  const runningJob = makeJob({
    state: "running",
    finished_at: null,
    progress: {
      stage: "downloading_audio",
      stage_index: 4,
      stage_count: 6,
      stage_fraction: 0.4,
      message: "Downloading audio",
      overall_fraction: 0.56,
      eta_s: 240,
    },
  });

  it("keeps a running analysis on screen through a dropped poll", async () => {
    let drop = false;
    let dropped = 0;
    api.getJob.mockImplementation(async () => {
      if (drop) {
        drop = false;
        dropped += 1;
        throw new TypeError("Failed to fetch");
      }
      return runningJob;
    });
    render(<ResultsScreen />);
    await screen.findByTestId("job-step");

    drop = true;
    await vi.waitFor(() => expect(dropped).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    // The progress stays; no full-page error for one missed answer.
    expect(screen.getByTestId("job-step")).toBeTruthy();
    expect(screen.queryByText("Couldn't load the results")).toBeNull();

    // The retry (2 s later) answers, and polling goes on.
    const calls = api.getJob.mock.calls.length;
    await vi.waitFor(
      () => expect(api.getJob.mock.calls.length).toBeGreaterThan(calls + 1),
      { timeout: 4000 },
    );
    expect(screen.getByTestId("job-step")).toBeTruthy();
  });

  it("says so once a running analysis has had no answer for about a minute", async () => {
    let down = false;
    api.getJob.mockImplementation(async () => {
      if (down) throw new TypeError("Failed to fetch");
      return runningJob;
    });
    render(<ResultsScreen />);
    await screen.findByTestId("job-step");

    const failuresBefore = api.getJob.mock.calls.length;
    down = true;
    await vi.waitFor(() =>
      expect(api.getJob.mock.calls.length).toBeGreaterThan(failuresBefore),
    );
    expect(screen.getByTestId("job-step")).toBeTruthy();

    // A minute passes before the next retry (2 s of real time here).
    const realNow = Date.now.bind(Date);
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + 61_000);
    try {
      expect(
        await screen.findByRole(
          "heading",
          { name: "Couldn't load the results" },
          { timeout: 4000 },
        ),
      ).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });
});
