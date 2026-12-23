// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { Activity, type MouseEvent, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClipEditor, facecamNote } from "@/components/editor/clip-editor";
import type {
  AnalysisResult,
  CandidateMedia,
  ClipCaptions,
  ClipTimeline,
  ClipTimelineParams,
  Export,
  Framing,
  Health,
  Job,
  JobOptions,
} from "@/lib/api/types";
import { automaticExportRequest, automaticLook } from "@/lib/automatic-outputs";
import {
  DEFAULT_FACECAM_FRACTION,
  defaultMainCrop,
  facecamPaneAspect,
  mainPaneAspect,
  paneVideoPlacement,
  screenshareTopFraction,
  stackedGameplayCrop,
  toRatio,
  toRequestRect,
} from "@/lib/crop";
import { PHONE_QUERY } from "@/lib/use-media-query";

const params = vi.hoisted(() => ({
  jobId: "job_1",
  candidateId: "c001",
  search: "",
}));

const api = vi.hoisted(() => ({
  getHealth: vi.fn(),
  getJob: vi.fn(),
  getResult: vi.fn(),
  getCandidateMedia: vi.fn(),
  getFraming: vi.fn(),
  getClipTimeline: vi.fn(),
  getClipCaptions: vi.fn(),
  createExport: vi.fn(),
  getExport: vi.fn(),
  resolveUrl: vi.fn((url: string) => url),
}));

// The export poll's waiters, so a test can check that unmounting cancels the pending wait.
const waiters = vi.hoisted(
  () =>
    [] as {
      wait: ReturnType<typeof vi.fn>;
      cancelAll: ReturnType<typeof vi.fn>;
    }[],
);

vi.mock("@/lib/poll", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/poll")>();
  return {
    ...actual,
    createPollWaiter: () => {
      const waiter = actual.createPollWaiter();
      const spied = {
        wait: vi.fn(waiter.wait),
        cancelAll: vi.fn(waiter.cancelAll),
      };
      waiters.push(spied);
      return spied;
    },
  };
});

vi.mock("next/navigation", () => ({
  useParams: () => ({
    jobId: params.jobId,
    candidateId: params.candidateId,
  }),
  useSearchParams: () => new URLSearchParams(params.search),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event: MouseEvent) => event.preventDefault()}
      {...rest}
    >
      {children}
    </a>
  ),
}));

// The top bar's mock-data chip and setup checks have their own tests.
vi.mock("@/components/shell/shell-status", () => ({
  ShellStatus: () => null,
}));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 30,
  getApiClient: () => api,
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

const ALL_LAYOUTS = ["center_crop", "stacked", "fit", "screenshare"];

const NO_CAPTIONS: ClipCaptions = {
  status: "none",
  export_id: null,
  start_s: null,
  end_s: null,
  lines: [],
};

const AVAILABLE_MEDIA: CandidateMedia = {
  job_id: "job_1",
  candidate_id: "c001",
  video_id: "9000000001",
  preview: {
    status: "available",
    kind: "video_file",
    url: "/mock-media/preview.mp4",
    media_start_s: 88,
    media_end_s: 178,
    reason: null,
    message: null,
  },
  export: {
    status: "available",
    reason: null,
    message: null,
    min_start_s: 88,
    max_end_s: 178,
    max_duration_s: 90,
    layouts: ALL_LAYOUTS,
  },
};

const MOCK_FACECAM = { x: 0.02, y: 0.64, w: 0.25, h: 0.32 };

const FRAMING_READY: Framing = {
  status: "ready",
  source_width: 1920,
  source_height: 1080,
  facecam: MOCK_FACECAM,
  facecam_source: "detected",
  default_layout: "stacked",
  stacked_facecam_fraction: 0.35,
  message: null,
};

/** Pipeline mode before #260: no framing, so the editor guesses and starts with Fill. */
const FRAMING_UNAVAILABLE: Framing = {
  status: "unavailable",
  source_width: null,
  source_height: null,
  facecam: null,
  facecam_source: null,
  default_layout: "center_crop",
  stacked_facecam_fraction: 0.35,
  message: "Facecam framing isn't available on this server yet.",
};

const HEALTH: Health = {
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: [...ALL_LAYOUTS, "configured_region"],
};

/** Job options as the setup page sends them; the built-in profiles pick Split facecam. */
function jobOptions(overrides: Partial<JobOptions> = {}): JobOptions {
  return {
    range_start_s: null,
    range_end_s: null,
    clip_length: "auto",
    outputs: { clips: true, highlights: false },
    layout: null,
    caption_style: null,
    captions: null,
    ...overrides,
  };
}

function makeJob(options: JobOptions | undefined): Job {
  return {
    job_id: "job_1",
    video_id: "9000000001",
    video_path: null,
    state: "done",
    progress: null,
    warnings: [],
    error: null,
    created_at: "2026-11-20T11:00:00Z",
    started_at: "2026-11-20T11:00:01Z",
    updated_at: "2026-11-20T11:01:00Z",
    finished_at: "2026-11-20T11:01:00Z",
    options,
  };
}

function makeExport(
  state: Export["state"],
  overrides: Partial<Export> = {},
): Export {
  return {
    export_id: "exp_1",
    job_id: "job_1",
    candidate_id: "c001",
    video_id: "9000000001",
    start_s: 113,
    end_s: 149,
    layout: "center_crop",
    captions: false,
    state,
    progress:
      state === "running"
        ? {
            stage: "rendering",
            stage_index: 3,
            stage_count: 3,
            stage_fraction: 0.5,
            message: "Rendering clip",
          }
        : null,
    error: null,
    download_url: state === "done" ? "/mock-media/clip.mp4" : null,
    created_at: "2026-11-20T12:01:00Z",
    started_at: state === "queued" ? null : "2026-11-20T12:01:01Z",
    updated_at: "2026-11-20T12:01:02Z",
    finished_at:
      state === "done" || state === "failed" ? "2026-11-20T12:01:05Z" : null,
    ...overrides,
  };
}

/** The Fill crop the editor starts with on a 16:9 source: the centred 9:16 column. */
const FILL_CROP = toRequestRect(
  defaultMainCrop("center_crop", null, DEFAULT_FACECAM_FRACTION, null)!,
);

/** A trim handle on the timeline: a slider at one end of the trimmed range. */
function trimHandle(edge: "start" | "end"): HTMLElement {
  return screen.getByRole("slider", {
    name: edge === "start" ? "Clip start" : "Clip end",
  });
}

/** Where an edge of the trim is, from its handle. */
function trimValue(edge: "start" | "end"): number {
  return Number(trimHandle(edge).getAttribute("aria-valuenow"));
}

/** Move an edge by whole seconds from its handle: Shift+arrow moves it 1 s per press. */
function nudge(edge: "start" | "end", seconds: number) {
  for (let i = 0; i < Math.abs(seconds); i += 1) {
    fireEvent.keyDown(trimHandle(edge), {
      key: seconds < 0 ? "ArrowLeft" : "ArrowRight",
      shiftKey: true,
    });
  }
}

/** A trim control is locked: a disabled button, or a handle marked `aria-disabled`. */
function isLocked(control: HTMLElement): boolean {
  return (
    control.getAttribute("aria-disabled") === "true" ||
    (control as HTMLButtonElement).disabled === true
  );
}

/**
 * The trim handles stay locked until candidate media (the export limits) has loaded. Wait for
 * them to unlock before editing; `reach` also waits for how far the start and end can go.
 */
async function waitForMediaLimits(reach?: { start: number; end: number }) {
  await vi.waitFor(() => {
    expect(isLocked(trimHandle("start"))).toBe(false);
    if (reach) {
      expect(Number(trimHandle("start").getAttribute("aria-valuemin"))).toBe(
        reach.start,
      );
      expect(Number(trimHandle("end").getAttribute("aria-valuemax"))).toBe(
        reach.end,
      );
    }
  });
}

/** A timeline answer for the span asked for: flat lanes and a three-tile filmstrip. */
function makeTimeline(startS: number, endS: number): ClipTimeline {
  const points = Math.ceil(endS - startS);
  const slice = (endS - startS) / 3;
  return {
    status: "ready",
    message: null,
    start_s: startS,
    end_s: endS,
    step_s: 1,
    waveform: Array.from({ length: points }, () => 0.5),
    chat: Array.from({ length: points }, () => 2),
    filmstrip: {
      status: "ready",
      url: "/mock-media/filmstrip.jpg",
      frame_count: 3,
      frame_times_s: [0, 1, 2].map((k) => startS + (k + 0.5) * slice),
      tile_width: 160,
      tile_height: 90,
      reason: null,
      message: null,
    },
  };
}

/** Export availability for "unavailable": the contract sends null limits and no layouts. */
const UNAVAILABLE_EXPORT: CandidateMedia["export"] = {
  status: "unavailable",
  reason: "fetch_failed",
  message:
    "Export isn't available: downloading the video failed. Trying again later may work.",
  min_start_s: null,
  max_end_s: null,
  max_duration_s: null,
  layouts: [],
};

/** Both trim handles. */
function trimControls(): HTMLElement[] {
  return [trimHandle("start"), trimHandle("end")];
}

function exportButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Export" }) as HTMLButtonElement;
}

/** The canvas once the framing has settled and the preview shows. */
async function readyCanvas(): Promise<HTMLElement> {
  await screen.findByLabelText("Preview of clip 1");
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  return screen.getByTestId("editor-canvas");
}

/** Act as a phone for `body`: PHONE_QUERY matches. */
async function onPhone(body: () => Promise<void>) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  try {
    await body();
  } finally {
    vi.unstubAllGlobals();
  }
}

/** Pick a layout from the toolbar's Layout menu. */
async function pickLayout(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: /^Layout:/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name }));
}

describe("ClipEditor", () => {
  beforeEach(() => {
    window.localStorage.clear();
    params.search = "";
    waiters.length = 0;
    api.getHealth.mockResolvedValue(HEALTH);
    api.getJob.mockResolvedValue(makeJob(undefined));
    api.getFraming.mockResolvedValue(FRAMING_UNAVAILABLE);
    api.getClipCaptions.mockResolvedValue(NO_CAPTIONS);
    api.getClipTimeline.mockImplementation(
      async (
        _jobId: string,
        _candidateId: string,
        request?: ClipTimelineParams,
      ) => makeTimeline(request?.start_s ?? 88, request?.end_s ?? 178),
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("trims with the handles, resets, picks a layout and captions, and exports to done", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("queued"),
      created: true,
    });
    api.getExport
      .mockResolvedValueOnce(makeExport("running"))
      .mockResolvedValue(makeExport("done"));

    render(<ClipEditor />);

    await waitForMediaLimits();
    expect(trimValue("start")).toBe(118);
    expect(trimValue("end")).toBe(148);
    await readyCanvas();

    nudge("start", -5);
    nudge("end", 1);
    expect(trimValue("start")).toBe(113);
    expect(trimValue("end")).toBe(149);

    // Reset restores the candidate's original bounds, then trim again for the export.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(trimValue("start")).toBe(118);
    expect(trimValue("end")).toBe(148);

    nudge("start", -5);
    nudge("end", 1);
    await pickLayout("Split facecam");
    fireEvent.click(screen.getByRole("button", { name: "Captions: Classic" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Off" }));
    expect(screen.getByRole("button", { name: "Captions: Off" })).toBeTruthy();

    fireEvent.click(exportButton());

    const download = await screen.findByRole("link", { name: "Download clip" });
    expect(download.getAttribute("href")).toBe("/mock-media/clip.mp4");
    expect(screen.getByRole("button", { name: /^Share/ })).toBeTruthy();
    // Nobody moved a box, so the export sends none: the server frames the clip itself (its
    // facecam detection, preset and fallback note), not from the editor's bottom-left guess.
    expect(api.createExport).toHaveBeenCalledWith({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 113,
      end_s: 149,
      layout: "stacked",
      captions: false,
    });
  });

  it("goes back to the results with the clip selected", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    const back = await screen.findByRole("link", { name: "Back to results" });
    expect(back.getAttribute("href")).toBe("/jobs/job_1/results?clip=c001");
  });

  it("labels the caption as a sample until the clip has a captioned render (§ 6.9)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();

    await vi.waitFor(() =>
      expect(screen.getByTestId("caption-sample-label").textContent).toBe(
        "Sample captions",
      ),
    );
    const sample = screen.getByTestId("caption-sample");
    expect(sample.getAttribute("data-caption-source")).toBe("sample");
    expect(sample.textContent).toBe("Your words here");
    expect(api.getClipCaptions).toHaveBeenCalledWith("job_1", "c001");
  });

  it("draws the clip's own words at the playhead once its render's captions are in (§ 6.9)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getClipCaptions.mockResolvedValue({
      status: "ready",
      export_id: "exp_1",
      start_s: 118,
      end_s: 148,
      lines: [
        {
          text: "no way that happened",
          start_s: 117.5,
          end_s: 119.5,
          words: [
            { text: "no", start_s: 117.5, end_s: 117.8 },
            { text: "way", start_s: 117.8, end_s: 118.2 },
            { text: "that", start_s: 118.2, end_s: 118.6 },
            { text: "happened", start_s: 118.6, end_s: 119.5 },
          ],
        },
      ],
    } satisfies ClipCaptions);

    render(<ClipEditor />);
    await readyCanvas();

    const sample = screen.getByTestId("caption-sample");
    await vi.waitFor(() =>
      expect(sample.getAttribute("data-caption-source")).toBe("clip"),
    );
    // The playhead rests on the clip's start, 118 s: "way" is the word being spoken.
    expect(sample.textContent).toBe("no way that happened");
    expect(screen.queryByTestId("caption-sample-label")).toBeNull();
  });

  it("swaps the sample for the clip's own words when its render finishes after the editor opens (#349)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    let finish: (() => void) | null = null;
    api.getClipCaptions
      .mockResolvedValueOnce({ ...NO_CAPTIONS, status: "preparing" })
      .mockImplementation(
        () =>
          new Promise<ClipCaptions>((resolve) => {
            finish = () =>
              resolve({
                status: "ready",
                export_id: "exp_1",
                start_s: 118,
                end_s: 148,
                lines: [
                  {
                    text: "it finished rendering",
                    start_s: 117.5,
                    end_s: 119.5,
                    words: [],
                  },
                ],
              });
          }),
      );

    render(<ClipEditor />);
    await readyCanvas();

    // The clip's captioned render is still being made: a labelled sample meanwhile.
    await vi.waitFor(() =>
      expect(screen.getByTestId("caption-sample-label").textContent).toBe(
        "Sample captions · clip rendering…",
      ),
    );
    const sample = screen.getByTestId("caption-sample");
    expect(sample.getAttribute("data-caption-source")).toBe("sample");
    // The editor asks again by itself, with no export of its own and no reload.
    await vi.waitFor(() => expect(finish).not.toBeNull(), { timeout: 5000 });
    finish!();

    await vi.waitFor(() =>
      expect(sample.getAttribute("data-caption-source")).toBe("clip"),
    );
    expect(sample.textContent).toBe("it finished rendering");
    expect(screen.queryByTestId("caption-sample-label")).toBeNull();
    expect(api.getClipCaptions).toHaveBeenCalledTimes(2);
    expect(api.createExport).not.toHaveBeenCalled();
  });

  it("keeps the sample's jump to a spoken line when the preview loads after it", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_MODE", "sample");
    try {
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
      api.getClipCaptions.mockResolvedValue({
        status: "ready",
        export_id: "exp_1",
        start_s: 118,
        end_s: 148,
        lines: [{ text: "later words", start_s: 130, end_s: 132, words: [] }],
      } satisfies ClipCaptions);

      render(<ClipEditor />);
      await readyCanvas();
      const video = document.querySelector<HTMLVideoElement>(
        'video[src="/mock-media/preview.mp4"]',
      );
      expect(video?.readyState).toBe(0);
      await vi.waitFor(() =>
        expect(
          screen
            .getByTestId("caption-sample")
            .getAttribute("data-caption-source"),
        ).toBe("clip"),
      );

      // Captions opens before the video has its metadata: the jump waits for it.
      fireEvent.click(
        screen.getAllByRole("button", { name: /^captions$/i })[0],
      );
      fireEvent.loadedMetadata(video!);
      expect(video!.currentTime).toBe(131 - 88);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("starts on Fill for a job without a layout, even with a facecam, so an untouched export is the automatic one (#268)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);
    const options = jobOptions({ caption_style: "bold", captions: true });
    api.getJob.mockResolvedValue(makeJob(options));
    api.createExport.mockResolvedValue({
      export: makeExport("done", { layout: "center_crop" }),
      created: false,
    });

    render(<ClipEditor />);

    const canvas = await readyCanvas();
    expect(canvas.getAttribute("data-layout")).toBe("center_crop");
    expect(screen.getByRole("button", { name: "Layout: Fill" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Captions: Bold" })).toBeTruthy();
    await waitForMediaLimits();

    fireEvent.click(exportButton());
    // Exactly the clip's automatic export (§ 6.1a), so the server returns that render.
    const automatic = automaticExportRequest(
      "job_1",
      RESULT.candidates[0],
      AVAILABLE_MEDIA.export,
      options,
      automaticLook(options, true, HEALTH.caption_styles),
    );
    expect(automatic).toEqual({
      job_id: "job_1",
      candidate_id: "c001",
      start_s: 118,
      end_s: 148,
      layout: "center_crop",
      captions: true,
      caption_style: "bold",
    });
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(automatic),
    );
  });

  it("sends the job's caption colours with an untouched export, so the server returns the automatic render", async () => {
    api.getHealth.mockResolvedValue({ ...HEALTH, caption_options: true });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    const options = jobOptions({
      captions: true,
      caption_options: {
        text_color: "#4ADE80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    });
    api.getJob.mockResolvedValue(makeJob(options));
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: false,
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    // The canvas shows the job's look: its colour, at the top.
    const sample = screen.getByTestId("caption-sample");
    expect(
      sample
        .querySelector("[data-caption-edge]")
        ?.getAttribute("data-caption-edge"),
    ).toBe("top");
    expect(
      (sample.querySelector("[data-sample-style]") as HTMLElement).style.color,
    ).toBe("rgb(74, 222, 128)");
    // Nothing to reset: the job's own look isn't a change.
    expect(
      (screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(exportButton());
    const automatic = automaticExportRequest(
      "job_1",
      RESULT.candidates[0],
      AVAILABLE_MEDIA.export,
      options,
      automaticLook(options, true, HEALTH.caption_styles),
    );
    expect(automatic?.caption_options).toEqual(options.caption_options);
    // The same request: the editor names the classic style the automatic request leaves out,
    // which the server counts as the same (§ 6.1).
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith({
        ...automatic,
        caption_style: "classic",
      }),
    );
  });

  it("picks caption colours and placement in the Captions panel, sends them, and Reset brings back the job's", async () => {
    api.getHealth.mockResolvedValue({ ...HEALTH, caption_options: true });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    const options = jobOptions({
      captions: true,
      caption_options: {
        text_color: null,
        stroke_color: null,
        highlight_color: "#FFE600",
        placement: null,
      },
    });
    api.getJob.mockResolvedValue(makeJob(options));
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();

    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    const colours = within(panel).getByRole("group", {
      name: "Caption colours and placement",
    });
    // The canvas, over the video, is the preview: the panel has none of its own.
    expect(within(panel).queryByTestId("caption-options-preview")).toBeNull();
    // The job's highlight is the chosen chip.
    const highlight = within(colours).getByRole("radiogroup", {
      name: "Highlight",
    });
    expect(
      within(highlight)
        .getByRole("radio", { name: "Yellow" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(
      within(
        within(colours).getByRole("radiogroup", { name: "Text" }),
      ).getByRole("radio", { name: "Pink" }),
    );
    fireEvent.click(within(colours).getByRole("radio", { name: "Middle" }));
    expect(
      screen
        .getByTestId("caption-sample")
        .querySelector("[data-caption-edge]")
        ?.getAttribute("data-caption-edge"),
    ).toBe("center");

    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(
        expect.objectContaining({
          captions: true,
          caption_options: {
            text_color: "#F472B6",
            stroke_color: null,
            highlight_color: "#FFE600",
            placement: "center",
          },
        }),
      ),
    );

    // Reset puts back the job's look; Export then asks for it again.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await vi.waitFor(() => expect(exportButton().disabled).toBe(false));
    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenLastCalledWith(
        expect.objectContaining({
          caption_options: options.caption_options,
        }),
      ),
    );
  });

  it("shows the caption look on the canvas without a playable preview: unavailable, or failing to play", async () => {
    api.getHealth.mockResolvedValue({ ...HEALTH, caption_options: true });
    api.getResult.mockResolvedValue(RESULT);
    const options = jobOptions({
      captions: true,
      caption_options: {
        text_color: "#4ADE80",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    });
    api.getJob.mockResolvedValue(makeJob(options));
    // No preview at all: the server can't make one for this moment.
    api.getCandidateMedia.mockResolvedValue({
      ...AVAILABLE_MEDIA,
      preview: {
        status: "unavailable",
        kind: null,
        url: null,
        media_start_s: null,
        media_end_s: null,
        reason: "source_unavailable",
        message: "The VOD can't be downloaded.",
      },
    });

    const { unmount } = render(<ClipEditor />);
    expect(await screen.findByText("Video unavailable")).toBeTruthy();
    const expectSample = () => {
      const sample = screen.getByTestId("caption-sample");
      expect(
        sample
          .querySelector("[data-caption-edge]")
          ?.getAttribute("data-caption-edge"),
      ).toBe("top");
      expect(
        (sample.querySelector("[data-sample-style]") as HTMLElement).style
          .color,
      ).toBe("rgb(74, 222, 128)");
    };
    expectSample();
    expect(
      screen.getByTestId("editor-canvas").querySelector("video"),
    ).toBeNull();
    // With no video under the canvas's sample, the Captions panel shows its own preview.
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const preview = within(
      screen.getByRole("region", { name: "Captions" }),
    ).getByTestId("caption-options-preview");
    expect(
      preview
        .querySelector("[data-caption-edge]")
        ?.getAttribute("data-caption-edge"),
    ).toBe("top");
    unmount();

    // A preview the browser can't play (a missing file, an unplayable codec).
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    render(<ClipEditor />);
    const video = await screen.findByLabelText("Preview of clip 1");
    fireEvent.error(video);
    expect(await screen.findByText("Preview playback failed")).toBeTruthy();
    expectSample();
  });

  it("warns that Top lands on the facecam only when the clip shows one", async () => {
    api.getHealth.mockResolvedValue({ ...HEALTH, caption_options: true });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    const options = jobOptions({
      layout: "stacked",
      captions: true,
      caption_options: {
        text_color: null,
        stroke_color: null,
        highlight_color: null,
        placement: "top",
      },
    });
    api.getJob.mockResolvedValue(makeJob(options));
    const note =
      "On Split facecam, Top puts the captions on the facecam, across the streamer; Default keeps them on the content.";

    // The framing found a facecam: the note.
    api.getFraming.mockResolvedValue(FRAMING_READY);
    const { unmount } = render(<ClipEditor />);
    await readyCanvas();
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    expect(
      within(screen.getByRole("region", { name: "Captions" })).getByText(note),
    ).toBeTruthy();
    unmount();

    // None was found (the render falls back): no note.
    api.getFraming.mockResolvedValue({
      ...FRAMING_READY,
      facecam: null,
      facecam_source: null,
    });
    render(<ClipEditor />);
    await readyCanvas();
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    expect(
      within(panel).getByRole("group", {
        name: "Caption colours and placement",
      }),
    ).toBeTruthy();
    expect(within(panel).queryByText(note)).toBeNull();
  });

  it("doesn't call the server too old before /health answers, or when it can't be asked", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    // Still waiting: the control shows, waiting (disabled), without the "newer server" reason.
    api.getHealth.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<ClipEditor />);
    await screen.findByLabelText("Preview of clip 1");
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    let panel = screen.getByRole("region", { name: "Captions" });
    expect(
      within(panel).queryByTestId("caption-options-unsupported"),
    ).toBeNull();
    expect(
      within(panel)
        .getByRole("group", { name: "Caption colours and placement" })
        .hasAttribute("inert"),
    ).toBe(true);
    unmount();

    // The request failed: offered as usual (captions start off then; turning them on is enough).
    api.getHealth.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<ClipEditor />);
    await screen.findByLabelText("Preview of clip 1");
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    panel = screen.getByRole("region", { name: "Captions" });
    const show = within(panel).getByRole("switch", { name: "Show captions" });
    await vi.waitFor(() =>
      expect((show as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(show);
    await vi.waitFor(() =>
      expect(
        within(panel)
          .getByRole("group", { name: "Caption colours and placement" })
          .hasAttribute("inert"),
      ).toBe(false),
    );
    expect(
      within(panel).queryByTestId("caption-options-unsupported"),
    ).toBeNull();
  });

  it("says caption colours need a newer server when it doesn't render them", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();

    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    expect(
      within(panel).getByTestId("caption-options-unsupported").textContent,
    ).toMatch(/newer AutoClipper server/);
    expect(
      within(panel).queryByRole("group", {
        name: "Caption colours and placement",
      }),
    ).toBeNull();
  });

  it("starts on Split facecam for a stacked job, the framing's facecam in its box, and an untouched export is the automatic one (#268)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);
    const options = jobOptions({ layout: "stacked" });
    api.getJob.mockResolvedValue(makeJob(options));
    api.createExport.mockResolvedValue({
      export: makeExport("done", { layout: "stacked" }),
      created: false,
    });

    render(<ClipEditor />);

    const canvas = await readyCanvas();
    expect(canvas.getAttribute("data-layout")).toBe("stacked");
    expect(within(canvas).getByTestId("facecam-pane")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Layout: Split facecam" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Captions: Classic" }),
    ).toBeTruthy();
    await waitForMediaLimits();

    fireEvent.click(exportButton());
    const automatic = automaticExportRequest(
      "job_1",
      RESULT.candidates[0],
      AVAILABLE_MEDIA.export,
      options,
      automaticLook(options, true, HEALTH.caption_styles),
    );
    // The editor names the default style; the server counts null and classic as one (§ 6.6).
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith({
        ...automatic,
        caption_style: "classic",
      }),
    );
    expect(automatic).toMatchObject({ layout: "stacked", captions: true });
    expect(automatic).not.toHaveProperty("caption_style");
  });

  it("starts on Fill for an automatic configured-region clip, which has no tile here", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue({
      ...AVAILABLE_MEDIA,
      export: {
        ...AVAILABLE_MEDIA.export,
        layouts: [...ALL_LAYOUTS, "configured_region"],
      },
    });
    api.getFraming.mockResolvedValue(FRAMING_READY);
    api.getJob.mockResolvedValue(
      makeJob(jobOptions({ layout: "configured_region" })),
    );

    render(<ClipEditor />);

    const canvas = await readyCanvas();
    expect(canvas.getAttribute("data-layout")).toBe("center_crop");
  });

  it("lists only the layouts /health lists, with a check mark on the current one", async () => {
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      layouts: ["stacked", "center_crop"],
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();

    fireEvent.click(screen.getByRole("button", { name: "Layout: Fill" }));
    const menu = screen.getByRole("menu", { name: "Layout" });
    const items = within(menu).getAllByRole("menuitemradio");
    expect(items.map((item) => item.textContent)).toEqual([
      "Split facecam",
      "Fill",
    ]);
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: "Fill" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(menu)
        .getByRole("menuitemradio", { name: "Split facecam" })
        .getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("previews each layout on the canvas and sends only the boxes the user moved", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);
    const canvas = await readyCanvas();
    await waitForMediaLimits();

    // The tool strip's Layout panel: four thumbnails.
    fireEvent.click(screen.getByRole("button", { name: "Layout" }));
    const panel = screen.getByRole("region", { name: "Layout" });
    const picker = within(panel).getByRole("radiogroup", { name: "Layout" });
    expect(within(picker).getAllByRole("radio")).toHaveLength(4);

    fireEvent.click(within(picker).getByRole("radio", { name: "Full frame" }));
    expect(canvas.getAttribute("data-layout")).toBe("fit");
    expect(within(canvas).queryByTestId("facecam-pane")).toBeNull();
    // Full frame shows the whole frame, so there's nothing to crop.
    expect(
      (screen.getByRole("button", { name: "Crop" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    const fitRequest = api.createExport.mock.calls[0][0];
    expect(fitRequest.layout).toBe("fit");
    expect(fitRequest.crop).toBeUndefined();
    expect(fitRequest.facecam_crop).toBeUndefined();

    fireEvent.click(
      within(picker).getByRole("radio", { name: "Screen share" }),
    );
    expect(canvas.getAttribute("data-layout")).toBe("screenshare");
    expect(within(canvas).getByTestId("facecam-pane")).toBeTruthy();
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(2));
    const screenshareRequest = api.createExport.mock.calls[1][0];
    expect(screenshareRequest.layout).toBe("screenshare");
    expect(screenshareRequest.crop).toBeUndefined();
    expect(screenshareRequest.facecam_crop).toBeUndefined();

    fireEvent.click(within(picker).getByRole("radio", { name: "Fill" }));
    expect(canvas.getAttribute("data-layout")).toBe("center_crop");
    expect(within(canvas).queryByTestId("facecam-pane")).toBeNull();
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(3));
    const fillRequest = api.createExport.mock.calls[2][0];
    expect(fillRequest.layout).toBe("center_crop");
    expect(fillRequest.crop).toBeUndefined();
    expect(fillRequest.facecam_crop).toBeUndefined();

    // Moving the Fill box sends it; Fill has no facecam box.
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Frame box" }), {
      key: "ArrowLeft",
    });
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(4));
    const movedRequest = api.createExport.mock.calls[3][0];
    expect(movedRequest.crop).toMatchObject({
      y: FILL_CROP.y,
      w: FILL_CROP.w,
      h: FILL_CROP.h,
    });
    expect(movedRequest.crop.x).toBeCloseTo(FILL_CROP.x - 0.01, 4);
    expect(movedRequest.facecam_crop).toBeUndefined();
  });

  it("leaves crop mode with Done, Escape or a click away from the crop tools, keeping the boxes", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    await pickLayout("Split facecam");
    const crop = () => screen.getByRole("button", { name: "Crop" });

    // Done, under the frame.
    fireEvent.click(crop());
    const box = screen.getByRole("group", { name: "Content box" });
    const before = box.style.left;
    fireEvent.keyDown(box, { key: "ArrowLeft", shiftKey: true });
    const moved = screen.getByRole("group", { name: "Content box" }).style.left;
    expect(moved).not.toBe(before);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(crop().getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("crop-frame")).toBeNull();

    // The move stuck: crop mode opens on it again.
    fireEvent.click(crop());
    expect(screen.getByRole("group", { name: "Content box" }).style.left).toBe(
      moved,
    );

    // Escape.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(crop().getAttribute("aria-pressed")).toBe("false");

    // A press on the boxes or the timeline keeps it open; one away from the tools closes it.
    fireEvent.click(crop());
    fireEvent.pointerDown(screen.getByRole("group", { name: "Content box" }));
    fireEvent.pointerDown(screen.getByTestId("editor-timeline"));
    expect(crop().getAttribute("aria-pressed")).toBe("true");
    fireEvent.pointerDown(document.body);
    expect(crop().getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("crop-frame")).toBeNull();
  });

  it("closes a tool panel with Escape or its ✕ and returns focus to its strip button", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();
    const layoutTool = screen.getByRole("button", { name: "Layout" });
    const captionsTool = screen.getByRole("button", { name: "Captions" });

    // Escape inside the panel.
    fireEvent.click(layoutTool);
    const panel = screen.getByRole("region", { name: "Layout" });
    const fill = within(panel).getByRole("radio", { name: "Fill" });
    fill.focus();
    fireEvent.keyDown(fill, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Layout" })).toBeNull();
    expect(document.activeElement).toBe(layoutTool);

    // The ✕.
    fireEvent.click(captionsTool);
    fireEvent.click(screen.getByRole("button", { name: "Close captions" }));
    expect(screen.queryByRole("region", { name: "Captions" })).toBeNull();
    expect(document.activeElement).toBe(captionsTool);

    // Escape on the strip button that opened it.
    fireEvent.click(captionsTool);
    captionsTool.focus();
    fireEvent.keyDown(captionsTool, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Captions" })).toBeNull();
    expect(document.activeElement).toBe(captionsTool);
    // With no panel open, Escape on a strip button does nothing.
    fireEvent.keyDown(layoutTool, { key: "Escape" });
    expect(layoutTool.getAttribute("aria-pressed")).toBe("false");
  });

  it("moves focus into a phone's tool sheet, so the timeline's keys stay out of it", async () => {
    await onPhone(async () => {
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

      render(<ClipEditor />);
      await readyCanvas();
      await waitForMediaLimits();
      const layoutTool = screen.getByRole("button", { name: "Layout" });
      layoutTool.focus();
      fireEvent.click(layoutTool);

      const sheet = screen.getByRole("region", { name: "Layout" });
      expect(document.activeElement).toBe(sheet);
      // I and the arrows typed with the sheet open don't move the timeline behind it.
      fireEvent.keyDown(sheet, { key: "ArrowRight", shiftKey: true });
      fireEvent.keyDown(sheet, { key: "i" });
      expect(trimValue("start")).toBe(118);

      // Switching tools moves focus into the new sheet; closing returns it to its button.
      const captionsTool = screen.getByRole("button", { name: "Captions" });
      fireEvent.click(captionsTool);
      const captions = screen.getByRole("region", { name: "Captions" });
      expect(document.activeElement).toBe(captions);
      fireEvent.keyDown(captions, { key: "Escape" });
      expect(document.activeElement).toBe(captionsTool);
    });
  });

  it("leaves focus on the strip button when a panel opens beside the canvas", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();
    const layoutTool = screen.getByRole("button", { name: "Layout" });
    layoutTool.focus();
    fireEvent.click(layoutTool);
    expect(screen.getByRole("region", { name: "Layout" })).toBeTruthy();
    expect(document.activeElement).toBe(layoutTool);
  });

  it("trims the facecam pane around the face, as the server does, until the box moves", async () => {
    const face = { x: 0.09, y: 0.67, w: 0.11, h: 0.16 };
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue({ ...FRAMING_READY, face });

    render(<ClipEditor />);
    const canvas = await readyCanvas();
    const ratio = toRatio(
      facecamPaneAspect("stacked", { width: 1920, height: 1080 }, 0.35)!,
      { width: 1920, height: 1080 },
    );
    const video = () =>
      within(canvas).getByTestId("facecam-pane").querySelector("video")!;
    const at = (value: string) => parseFloat(value);
    // The face is in the webcam's upper middle: the pane shows the box's top, not its middle.
    const faced = paneVideoPlacement(MOCK_FACECAM, ratio, face);
    const centred = paneVideoPlacement(MOCK_FACECAM, ratio);
    expect(at(video().style.top)).toBeCloseTo(at(faced.top), 2);
    expect(at(faced.top)).toBeGreaterThan(at(centred.top) + 5);

    // A moved box is the user's: the server centres it, and so does the canvas.
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    const box = await screen.findByTestId("crop-box-facecam");
    fireEvent.keyDown(box, { key: "ArrowRight" });
    const moved = { ...MOCK_FACECAM, x: 0.03 };
    const placed = paneVideoPlacement(moved, ratio);
    await vi.waitFor(() =>
      expect(at(video().style.top)).toBeCloseTo(at(placed.top), 2),
    );
    expect(at(video().style.left)).toBeCloseTo(at(placed.left), 2);
  });

  it("shows a placeholder in crop mode until the source frame's video has a frame", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));

    const frame = await screen.findByTestId("crop-frame");
    expect(within(frame).getByTestId("crop-frame-loading")).toBeTruthy();
    fireEvent.loadedData(frame.querySelector("video")!);
    expect(within(frame).queryByTestId("crop-frame-loading")).toBeNull();
  });

  it("shows the placeholder in crop mode while the preview is still prepared, then the video", async () => {
    api.getResult.mockResolvedValue(RESULT);
    // Export is ready (so Crop works) but the preview is still being cut: the editor polls.
    const preparing: CandidateMedia = {
      ...AVAILABLE_MEDIA,
      preview: {
        ...AVAILABLE_MEDIA.preview,
        status: "preparing",
        url: null,
        media_start_s: null,
        media_end_s: null,
        message: "Preparing the preview…",
      },
    };
    let ready = false;
    api.getCandidateMedia.mockImplementation(async () =>
      ready ? AVAILABLE_MEDIA : preparing,
    );

    render(<ClipEditor />);
    await waitForMediaLimits();
    const crop = screen.getByRole("button", { name: "Crop" });
    await vi.waitFor(() => expect(crop.hasAttribute("disabled")).toBe(false));
    fireEvent.click(crop);

    // No video yet: a placeholder over the frame, not a black box.
    const frame = await screen.findByTestId("crop-frame");
    expect(frame.querySelector("video")).toBeNull();
    expect(within(frame).getByTestId("crop-frame-loading")).toBeTruthy();

    // The preview arrives: the frame's video shows once it has a frame.
    ready = true;
    const video = await vi.waitFor(() => {
      const element = screen.getByTestId("crop-frame").querySelector("video");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(
      within(screen.getByTestId("crop-frame")).getByTestId(
        "crop-frame-loading",
      ),
    ).toBeTruthy();
    fireEvent.loadedData(video);
    expect(
      within(screen.getByTestId("crop-frame")).queryByTestId(
        "crop-frame-loading",
      ),
    ).toBeNull();
  });

  it("marks on the timeline where a Split facecam export framed in parts switches", async () => {
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue({
      ...FRAMING_READY,
      parts: [
        { start_s: 118, end_s: 131, kind: "facecam" },
        { start_s: 131, end_s: 148, kind: "full_camera" },
      ],
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    await vi.waitFor(() =>
      expect(screen.getAllByTestId("timeline-framing-switch")).toHaveLength(1),
    );
    expect(
      screen.getByTestId("timeline-framing-switch").getAttribute("title"),
    ).toBe("The clip switches to the streamer's camera here");

    // Another layout isn't framed in parts.
    await pickLayout("Fill");
    expect(screen.queryByTestId("timeline-framing-switch")).toBeNull();
  });

  it("keeps a black frame, not a placeholder, in crop mode when the preview can't play", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue({
      ...AVAILABLE_MEDIA,
      preview: {
        ...AVAILABLE_MEDIA.preview,
        status: "unavailable",
        url: null,
        media_start_s: null,
        media_end_s: null,
        reason: "source_unavailable",
        message: "The VOD can't be downloaded.",
      },
    });

    render(<ClipEditor />);
    await waitForMediaLimits();
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    const frame = await screen.findByTestId("crop-frame");
    // The canvas says why; the frame doesn't pretend to be loading.
    expect(within(frame).queryByTestId("crop-frame-loading")).toBeNull();
  });

  it("drags and resizes the crop boxes within the frame and exports them", async () => {
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();

    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    expect(
      screen.getByRole("button", { name: "Crop" }).getAttribute("aria-pressed"),
    ).toBe("true");
    const frame = screen.getByTestId("crop-frame");
    frame.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        width: 1000,
        height: 562.5,
        right: 1000,
        bottom: 562.5,
      }) as DOMRect;
    const gameplay = screen.getByRole("group", { name: "Content box" });
    const facecam = screen.getByRole("group", { name: "Facecam box" });
    expect(gameplay.style.left).toBe("27.5%");
    expect(facecam.style.left).toBe("2%");

    // Drag the gameplay box 10 % to the right: it stops at the frame's edge.
    fireEvent.pointerDown(gameplay, {
      button: 0,
      pointerType: "mouse",
      pointerId: 1,
      clientX: 500,
      clientY: 300,
    });
    fireEvent.pointerMove(gameplay, {
      pointerId: 1,
      clientX: 600,
      clientY: 300,
    });
    fireEvent.pointerUp(gameplay, { pointerId: 1, clientX: 600, clientY: 300 });
    expect(parseFloat(gameplay.style.left)).toBeCloseTo(37.5, 1);
    expect(gameplay.style.top).toBe("0%");
    // The box being worked on draws its corner handles above the other box's, so they stay
    // reachable where the boxes meet; the bodies keep their order.
    const handles = (id: string) =>
      frame.querySelector(`[data-crop-handles="${id}"]`) as HTMLElement;
    expect(document.activeElement).toBe(gameplay);
    expect(handles("main").className).toContain("z-40");
    expect(handles("facecam").className).not.toContain("z-40");
    expect(facecam.className).toContain("z-20");
    fireEvent.pointerDown(gameplay, {
      button: 0,
      pointerType: "mouse",
      pointerId: 2,
      clientX: 500,
      clientY: 300,
    });
    fireEvent.pointerMove(gameplay, {
      pointerId: 2,
      clientX: 990,
      clientY: 300,
    });
    fireEvent.pointerUp(gameplay, { pointerId: 2 });
    const right =
      parseFloat(gameplay.style.left) + parseFloat(gameplay.style.width);
    expect(right).toBeCloseTo(100, 3);

    // Resize from the bottom-left handle: the box keeps the gameplay pane's shape.
    const handle = handles("main").querySelector(
      '[data-corner="sw"]',
    ) as HTMLElement;
    fireEvent.pointerDown(handle, {
      button: 0,
      pointerType: "touch",
      pointerId: 3,
      clientX: parseFloat(gameplay.style.left) * 10,
      clientY: 562.5,
    });
    fireEvent.pointerMove(handle, {
      pointerId: 3,
      clientX: 760,
      clientY: 281.25,
    });
    fireEvent.pointerUp(handle, { pointerId: 3 });
    const w = parseFloat(gameplay.style.width) / 100;
    const h = parseFloat(gameplay.style.height) / 100;
    expect(h).toBeCloseTo(0.5, 3);
    expect(((w * 1920) / (h * 1080)) * 1).toBeCloseTo(1080 / 1248, 3);
    expect(parseFloat(gameplay.style.top)).toBe(0);

    // Keyboard: arrows move the facecam box 1 %, 5 % with Shift.
    act(() => facecam.focus());
    expect(handles("facecam").className).toContain("z-40");
    expect(handles("main").className).not.toContain("z-40");
    fireEvent.keyDown(facecam, { key: "ArrowRight" });
    expect(facecam.style.left).toBe("3%");
    fireEvent.keyDown(facecam, { key: "ArrowUp", shiftKey: true });
    expect(facecam.style.top).toBe("59%");
    expect(screen.getByText(/^Facecam box: 3% from the left/)).toBeTruthy();

    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    const request = api.createExport.mock.calls[0][0];
    expect(request.facecam_crop).toEqual({
      x: 0.03,
      y: 0.59,
      w: 0.25,
      h: 0.32,
    });
    expect(request.crop.h).toBeCloseTo(0.5, 3);
    expect(request.crop.x + request.crop.w).toBeLessThanOrEqual(1);

    // Reset framing puts both boxes back where the server's framing starts them.
    fireEvent.click(screen.getByRole("button", { name: "Reset framing" }));
    expect(facecam.style.left).toBe("2%");
    expect(gameplay.style.left).toBe("27.5%");
    expect(
      (
        screen.getByRole("button", {
          name: "Reset framing",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("sends neither box untouched, and both once only the Split facecam box moves, as the canvas shows them", async () => {
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    const source = { width: 1920, height: 1080 };
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);
    api.createExport.mockResolvedValue({
      export: makeExport("done", { layout: "stacked" }),
      created: true,
    });

    render(<ClipEditor />);
    const canvas = await readyCanvas();
    await waitForMediaLimits();
    expect(canvas.getAttribute("data-layout")).toBe("stacked");

    // Untouched: neither box, so the server frames the clip itself.
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));
    const untouched = api.createExport.mock.calls[0][0];
    expect(untouched).not.toHaveProperty("crop");
    expect(untouched).not.toHaveProperty("facecam_crop");

    // Move only the facecam box, to the middle of the frame's lower half.
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    const facecam = screen.getByRole("group", { name: "Facecam box" });
    for (let i = 0; i < 10; i += 1) {
      fireEvent.keyDown(facecam, { key: "ArrowRight", shiftKey: true });
    }
    fireEvent.keyDown(facecam, { key: "ArrowUp", shiftKey: true });
    const moved = { x: 0.52, y: 0.59, w: 0.25, h: 0.32 };
    expect(parseFloat(facecam.style.left)).toBeCloseTo(52, 6);

    // The gameplay box moves off it, where the server would put its own pane (54 px in), and
    // the canvas shows that box.
    const shown = stackedGameplayCrop(source, 0.35, moved);
    expect(Math.round(shown.x * 1920)).toBe(54);
    const gameplay = screen.getByRole("group", { name: "Content box" });
    expect(parseFloat(gameplay.style.left) / 100).toBeCloseTo(shown.x, 6);
    const lead = within(canvas).getByLabelText("Preview of clip 1");
    const placement = paneVideoPlacement(
      shown,
      toRatio(mainPaneAspect("stacked", source, 0.35)!, source),
    );
    // (The DOM keeps percentages to a few decimals.)
    expect(parseFloat(lead.style.left)).toBeCloseTo(
      parseFloat(placement.left),
      2,
    );
    expect(parseFloat(lead.style.width)).toBeCloseTo(
      parseFloat(placement.width),
      2,
    );

    // The export sends both boxes as shown, so the render can't place the gameplay elsewhere.
    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(2));
    const request = api.createExport.mock.calls[1][0];
    expect(request.facecam_crop).toEqual(moved);
    expect(request.crop).toEqual(toRequestRect(shown));
  });

  it("draws the caption sample where the renderer puts it, on Screen share's seam", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);

    render(<ClipEditor />);
    await readyCanvas();
    const sample = () =>
      screen.getByTestId("caption-sample").firstElementChild as HTMLElement;
    const pickStyle = (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: /^Captions:/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name }));
    };

    // Split facecam: about 74 % down, and Minimal lower, 370 px above the bottom.
    expect(sample().style.top).toBe("74%");
    pickStyle("Minimal");
    expect(sample().style.bottom).toBe("19.3%");
    expect(sample().style.top).toBe("");

    // Screen share: every style, Minimal too, is centred on the seam above the facecam.
    await pickLayout("Screen share");
    const seam = screenshareTopFraction({ width: 1920, height: 1080 }) * 100;
    expect(parseFloat(sample().style.top)).toBeCloseTo(seam, 3);
    expect(sample().style.bottom).toBe("");
    pickStyle("Bold");
    expect(parseFloat(sample().style.top)).toBeCloseTo(seam, 3);
    expect(seam).toBeCloseTo((608 / 1920) * 100, 1);
  });

  describe("a clip of people talking to a camera", () => {
    const FOLLOWING: Framing = {
      ...FRAMING_READY,
      facecam: null,
      facecam_source: null,
      default_layout: "center_crop",
      parts: [{ start_s: 118, end_s: 148, kind: "full_camera" }],
      crop_path: [
        { at_s: 118, x: 0.3, ease_s: 0 },
        { at_s: 130, x: 0.7, ease_s: 0 },
      ],
    };
    /** Where the middle of the canvas's picture is across the source frame. */
    const shownMiddle = () => {
      const style = screen.getByLabelText("Preview of clip 1").style;
      return (
        (50 - Number.parseFloat(style.left)) / Number.parseFloat(style.width)
      );
    };

    beforeEach(() => {
      api.getJob.mockResolvedValue(
        makeJob(jobOptions({ layout: "stacked", captions: false })),
      );
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
      api.getFraming.mockResolvedValue(FOLLOWING);
      api.createExport.mockResolvedValue({
        export: makeExport("queued"),
        created: true,
      });
      api.getExport.mockResolvedValue(makeExport("queued"));
    });

    it("previews one crop that follows them, and an untouched export is the automatic one", async () => {
      render(<ClipEditor />);
      const canvas = await readyCanvas();

      expect(canvas.dataset.layout).toBe("center_crop");
      expect(screen.queryByTestId("facecam-pane")).toBeNull();
      expect(shownMiddle()).toBeCloseTo(0.3, 3);
      expect(
        screen.getByRole("button", { name: /^Layout: Split/ }),
      ).toBeTruthy();

      fireEvent.click(exportButton());
      await vi.waitFor(() => expect(api.createExport).toHaveBeenCalled());
      const request = api.createExport.mock.calls[0][0];
      expect(request.layout).toBe("stacked");
      expect(request).not.toHaveProperty("crop");
      expect(request).not.toHaveProperty("facecam_crop");
    });

    it("exports the box set by hand, whatever the path does", async () => {
      render(<ClipEditor />);
      await readyCanvas();
      fireEvent.click(screen.getByRole("button", { name: /^Crop/ }));

      const box = screen.getByRole("group", { name: /^Frame/ });
      expect(screen.queryByRole("group", { name: /^Facecam/ })).toBeNull();
      fireEvent.keyDown(box, { key: "ArrowRight" });
      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.31, 3));

      fireEvent.click(exportButton());
      await vi.waitFor(() => expect(api.createExport).toHaveBeenCalled());
      const request = api.createExport.mock.calls[0][0];
      expect(request.layout).toBe("center_crop");
      expect(request.crop.x + request.crop.w / 2).toBeCloseTo(0.31, 3);
      expect(request.crop.h).toBe(1);

      // And back to following.
      fireEvent.click(screen.getByRole("button", { name: "Reset framing" }));
      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.3, 3));
    });

    it("still follows them after a box was moved in Fill", async () => {
      render(<ClipEditor />);
      const canvas = await readyCanvas();
      await pickLayout("Fill");
      fireEvent.click(screen.getByRole("button", { name: /^Crop/ }));
      fireEvent.keyDown(screen.getByRole("group", { name: /^Frame/ }), {
        key: "ArrowRight",
      });
      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.51, 3));

      await pickLayout("Split facecam");

      expect(canvas.dataset.layout).toBe("center_crop");
      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.3, 3));
    });

    it("asks for the framing of a new trim once it settles", async () => {
      render(<ClipEditor />);
      await readyCanvas();
      await waitForMediaLimits();
      const trimmed: Framing = {
        ...FOLLOWING,
        crop_path: [{ at_s: 120, x: 0.6, ease_s: 0 }],
      };
      api.getFraming.mockResolvedValue(trimmed);

      nudge("start", 2);

      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.6, 3), 3000);
      expect(api.getFraming.mock.calls).toEqual([
        ["job_1", "c001"],
        ["job_1", "c001", { start_s: 120, end_s: 148 }],
      ]);

      // Undoing the trim goes back to the clip's own path, already known.
      nudge("start", -2);
      await vi.waitFor(() => expect(shownMiddle()).toBeCloseTo(0.3, 3));
    });
  });

  describe("a clip whose framing changes part-way", () => {
    const WIDE = 81 / 256;
    const IN_PARTS: Framing = {
      ...FRAMING_READY,
      parts: [
        {
          start_s: 118,
          end_s: 130,
          kind: "full_camera",
          crop: { x: 0.1, y: 0, w: WIDE, h: 1 },
        },
        {
          start_s: 130,
          end_s: 148,
          kind: "facecam",
          crop: { x: 0.3, y: 0, w: WIDE / 0.65, h: 1 },
          facecam_crop: { x: 0.02, y: 0.64, w: 0.25, h: 0.28 },
          facecam_fraction: 0.35,
        },
      ],
    };
    const shownLeft = () => {
      const { left, width } = screen.getByLabelText("Preview of clip 1").style;
      return -Number.parseFloat(left) / Number.parseFloat(width);
    };

    beforeEach(() => {
      api.getJob.mockResolvedValue(
        makeJob(jobOptions({ layout: "stacked", captions: false })),
      );
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
      api.getFraming.mockResolvedValue(IN_PARTS);
    });

    it("previews the part under the playhead, and a box set by hand throughout", async () => {
      render(<ClipEditor />);
      const canvas = await readyCanvas();
      expect(canvas.dataset.layout).toBe("center_crop");
      expect(shownLeft()).toBeCloseTo(0.1, 3);

      fireEvent.click(screen.getByRole("button", { name: /^Crop/ }));
      fireEvent.keyDown(screen.getByRole("group", { name: /^Content/ }), {
        key: "ArrowLeft",
      });
      await vi.waitFor(() => expect(canvas.dataset.layout).toBe("stacked"));
      expect(canvas.dataset.part).toBeUndefined();

      fireEvent.click(screen.getByRole("button", { name: "Reset framing" }));
      await vi.waitFor(() => expect(canvas.dataset.part).toBe("full_camera"));
      expect(shownLeft()).toBeCloseTo(0.1, 3);
    });

    it("asks for the framing of a new trim once it settles", async () => {
      render(<ClipEditor />);
      const canvas = await readyCanvas();
      await waitForMediaLimits();
      api.getFraming.mockResolvedValue({
        ...IN_PARTS,
        parts: [{ ...IN_PARTS.parts![1]!, start_s: 120 }],
      });

      nudge("start", 2);

      await vi.waitFor(
        () => expect(canvas.dataset.layout).toBe("stacked"),
        3000,
      );
      expect(api.getFraming.mock.calls.at(-1)).toEqual([
        "job_1",
        "c001",
        { start_s: 120, end_s: 148 },
      ]);
    });

    it("plays the whole frame for a highlights video, whatever the clip's parts", async () => {
      params.search = "from=highlights&clips=c001";
      render(<ClipEditor />);
      const canvas = await readyCanvas();
      expect(canvas.dataset.layout).toBe("source");
      expect(canvas.dataset.part).toBeUndefined();
    });

    it("keeps to the boxes with a server that doesn't say what each part shows", async () => {
      api.getFraming.mockResolvedValue({
        ...IN_PARTS,
        parts: IN_PARTS.parts!.map(({ start_s, end_s, kind }) => ({
          start_s,
          end_s,
          kind,
        })),
      });
      render(<ClipEditor />);
      const canvas = await readyCanvas();
      expect(canvas.dataset.layout).toBe("stacked");
      expect(canvas.dataset.part).toBeUndefined();
    });
  });

  it("shows a skeleton over the canvas while the framing is prepared, polling until ready", async () => {
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    let ready: (() => void) | null = null;
    api.getFraming
      .mockResolvedValueOnce({
        ...FRAMING_UNAVAILABLE,
        status: "preparing",
        message: "Looking for the facecam…",
      })
      .mockImplementation(
        () =>
          new Promise<Framing>((resolve) => {
            ready = () => resolve(FRAMING_READY);
          }),
      );

    render(<ClipEditor />);

    const skeleton = await screen.findByTestId("framing-skeleton");
    expect(skeleton.textContent).toBe("Looking for the facecam…");
    // The editor polls again while the framing is prepared.
    await vi.waitFor(() => expect(ready).not.toBeNull());
    ready!();
    const canvas = await readyCanvas();
    expect(canvas.getAttribute("data-layout")).toBe("stacked");
    expect(api.getFraming).toHaveBeenCalledTimes(2);
  });

  it("shows the export's progress in the Export button", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("queued"),
      created: true,
    });
    const polls: ((value: Export) => void)[] = [];
    api.getExport.mockImplementation(
      () => new Promise<Export>((resolve) => polls.push(resolve)),
    );
    const progressText = () =>
      screen.getByRole("progressbar", { name: "Exporting the clip" })
        .textContent;

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());

    await screen.findByRole("progressbar", { name: "Exporting the clip" });
    expect(progressText()).toBe("Queued");
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();

    await vi.waitFor(() => expect(polls).toHaveLength(1));
    polls[0](
      makeExport("running", {
        progress: {
          stage: "rendering",
          stage_index: 3,
          stage_count: 3,
          stage_fraction: 0.2,
          message: "Rendering clip",
          overall_fraction: 0.4,
        },
      }),
    );
    await vi.waitFor(() => expect(progressText()).toBe("Exporting 40%"));
    expect(
      screen
        .getByRole("progressbar", { name: "Exporting the clip" })
        .getAttribute("aria-valuenow"),
    ).toBe("40");

    await vi.waitFor(() => expect(polls).toHaveLength(2));
    polls[1](makeExport("done"));
    expect(
      await screen.findByRole("link", { name: "Download clip" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
  });

  it("keeps focus on Export while the clip renders and announces when it's ready", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("queued"),
      created: true,
    });
    const polls: ((value: Export) => void)[] = [];
    api.getExport.mockImplementation(
      () => new Promise<Export>((resolve) => polls.push(resolve)),
    );

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    const button = exportButton();
    button.focus();
    fireEvent.click(button);

    // The same button, now showing the progress, keeps focus and ignores presses.
    await screen.findByRole("progressbar", { name: "Exporting the clip" });
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Export queued");
    fireEvent.click(button);
    expect(api.createExport).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(polls).toHaveLength(1));
    polls[0](makeExport("done"));
    const download = await screen.findByRole("link", {
      name: "Download clip",
    });
    // Export hides (the same clip would only give the same render back), so focus moves on
    // to the download, now the main action, and the status line says the clip is ready.
    await vi.waitFor(() => expect(document.activeElement).toBe(download));
    expect(button.className).toContain("hidden");
    expect(
      screen.getByText("Clip ready.").closest('[role="status"]'),
    ).not.toBeNull();
  });

  it("moves focus to the download on a phone too, where Export hides once the clip is ready", async () => {
    await onPhone(async () => {
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
      api.createExport.mockResolvedValue({
        export: makeExport("queued"),
        created: true,
      });
      api.getExport.mockResolvedValue(makeExport("done"));

      render(<ClipEditor />);
      await readyCanvas();
      await waitForMediaLimits();
      const button = exportButton();
      button.focus();
      fireEvent.click(button);

      const download = await screen.findByRole("link", {
        name: "Download clip",
      });
      await vi.waitFor(() => expect(document.activeElement).toBe(download));
      expect(button.className).toContain("hidden");
    });
  });

  it("says the clip couldn't load when the server can't be reached, and tries again", async () => {
    api.getResult
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    expect(
      await screen.findByRole("heading", { name: "Couldn't load the clip" }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Can't reach the server. Check that AutoClipper is running, then try again.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await readyCanvas();
    expect(api.getResult).toHaveBeenCalledTimes(2);
  });

  it("shows a failed export quietly with Try again, which exports again", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport
      .mockResolvedValueOnce({
        export: makeExport("failed", {
          error: {
            code: "render_failed",
            message:
              "The clip couldn't be rendered. Try again, or pick another layout.",
            details: null,
          },
        }),
        created: true,
      })
      .mockResolvedValue({ export: makeExport("done"), created: true });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Export failed: The clip couldn't be rendered.",
    );
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Download clip" }),
    ).toBeTruthy();
    expect(api.createExport).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the server can't be reached when an export can't start, in the standard words", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue({ export: makeExport("done"), created: true });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Export failed. Can't reach the server. Check that AutoClipper is running, then try again.Try again",
    );
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Download clip" }),
    ).toBeTruthy();
  });

  it("says quietly when a render fell back, and shows nothing when it didn't (#218)", async () => {
    const note =
      "No facecam found in this part of the stream, so this clip is a center crop.";
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("queued", { layout: "stacked" }),
      created: true,
    });
    api.getExport.mockResolvedValueOnce(
      makeExport("done", {
        layout: "stacked",
        effective_layout: "center_crop",
        layout_note: note,
      }),
    );

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    await pickLayout("Split facecam");
    fireEvent.click(exportButton());

    await screen.findByRole("link", { name: "Download clip" });
    expect(screen.getByText(note)).toBeTruthy();

    // Changing the layout drops the finished render, and its note with it.
    await pickLayout("Fill");
    expect(screen.queryByText(note)).toBeNull();
    expect(screen.queryByRole("link", { name: "Download clip" })).toBeNull();

    // A render that used the layout as asked has no note.
    api.createExport.mockResolvedValue({
      export: makeExport("queued", { layout: "center_crop" }),
      created: true,
    });
    api.getExport.mockResolvedValue(
      makeExport("done", { layout: "center_crop", layout_note: null }),
    );
    fireEvent.click(exportButton());
    await screen.findByRole("link", { name: "Download clip" });
    expect(screen.queryByText(/no facecam found/i)).toBeNull();
  });

  it("keeps the timeline's keys out of an open tool panel", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();

    // With the Captions panel open and focus on its switch, Shift+→ twice and I would move the
    // playhead 2 s and the start there, out of sight under a phone's sheet.
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    const show = within(panel).getByRole("switch", { name: "Show captions" });
    show.focus();
    fireEvent.keyDown(show, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(show, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(show, { key: "i" });
    expect(trimValue("start")).toBe(118);
    expect(
      screen
        .getByRole("slider", { name: "Playhead" })
        .getAttribute("aria-valuenow"),
    ).toBe("118");

    // Outside the panel the same keys work.
    fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "i" });
    expect(trimValue("start")).toBe(120);
  });

  it("picks caption styles in the Captions panel", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();

    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    const show = within(panel).getByRole("switch", { name: "Show captions" });
    expect(show.getAttribute("aria-checked")).toBe("true");
    const styles = within(panel).getByRole("radiogroup", {
      name: "Caption style",
    });
    expect(within(styles).getAllByRole("radio")).toHaveLength(5);

    fireEvent.click(show);
    expect(show.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "Captions: Off" })).toBeTruthy();
    // Picking a style turns captions back on.
    fireEvent.click(within(styles).getByRole("radio", { name: "Karaoke" }));
    expect(show.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("button", { name: "Captions: Karaoke" }),
    ).toBeTruthy();

    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(
        expect.objectContaining({ captions: true, caption_style: "karaoke" }),
      ),
    );
  });

  it("keeps a finished export when the current caption option is picked again", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);
    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());
    await screen.findByRole("link", { name: "Download clip" });

    // The toolbar menu's current style, and the panel's switch and style, change nothing.
    fireEvent.click(screen.getByRole("button", { name: "Captions: Classic" }));
    const menu = screen.getByRole("menu", { name: "Captions" });
    fireEvent.click(
      within(menu).getByRole("menuitemradio", { name: "Classic" }),
    );
    expect(screen.getByRole("link", { name: "Download clip" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const panel = screen.getByRole("region", { name: "Captions" });
    fireEvent.click(within(panel).getByRole("radio", { name: "Classic" }));
    expect(screen.getByRole("link", { name: "Download clip" })).toBeTruthy();

    // A real change drops it.
    fireEvent.click(within(panel).getByRole("radio", { name: "Bold" }));
    expect(screen.queryByRole("link", { name: "Download clip" })).toBeNull();
  });

  it("shows the video unavailable state with contract reasons and disables export", async () => {
    for (const [reason, label] of [
      ["source_unavailable", "Source unavailable"],
      ["local_file_missing", "Local file missing"],
      ["fetch_failed", "Download failed"],
    ] as const) {
      api.getHealth.mockResolvedValue(HEALTH);
      api.getJob.mockResolvedValue(makeJob(undefined));
      api.getFraming.mockResolvedValue(FRAMING_UNAVAILABLE);
      api.getResult.mockResolvedValue(RESULT);
      api.getCandidateMedia.mockResolvedValue({
        job_id: "job_1",
        candidate_id: "c001",
        video_id: "9000000007",
        preview: {
          status: "unavailable",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason,
          message: `Preview unavailable for ${reason}.`,
        },
        export: {
          status: "unavailable",
          reason,
          message: `Export unavailable for ${reason}.`,
          min_start_s: null,
          max_end_s: null,
          max_duration_s: null,
          layouts: [],
        },
      });

      render(<ClipEditor />);

      expect(await screen.findByText("Video unavailable")).toBeTruthy();
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByText(`Reason: ${reason}`)).toBeTruthy();
      expect(
        screen.getByText(`Preview unavailable for ${reason}.`),
      ).toBeTruthy();
      expect(
        screen.getByText(new RegExp(`Export unavailable for ${reason}\\.`)),
      ).toBeTruthy();
      expect(exportButton().disabled).toBe(true);
      expect(
        (
          screen.getByRole("button", {
            name: /^Layout:/,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);

      cleanup();
      vi.clearAllMocks();
    }
  });

  it("polls candidate media while preparing until it becomes available", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockResolvedValueOnce({
        ...AVAILABLE_MEDIA,
        preview: {
          status: "preparing",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason: null,
          message: "Fetching the video for this moment…",
        },
      })
      .mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    expect(
      await screen.findByText("Fetching the video for this moment…"),
    ).toBeTruthy();
    expect(await screen.findByLabelText("Preview of clip 1")).toBeTruthy();
    expect(api.getCandidateMedia.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the handles inside the export bounds and clears stale renders", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("done"),
      created: true,
    });

    render(<ClipEditor />);

    // Candidate media bounds: min_start_s = 88, max_end_s = 178, max_duration_s = 90.
    await waitForMediaLimits({ start: 88, end: 178 });

    // Home takes the start as far back as the bounds allow; more presses stay there.
    fireEvent.keyDown(trimHandle("start"), { key: "Home" });
    expect(trimValue("start")).toBe(88);
    nudge("start", -3);
    expect(trimValue("start")).toBe(88);

    // End takes the end to start + max_duration_s (88 + 90 = 178), the bounds' end too.
    fireEvent.keyDown(trimHandle("end"), { key: "End" });
    expect(trimValue("end")).toBe(178);
    nudge("end", 3);
    expect(trimValue("end")).toBe(178);

    // Export once so the finished clip appears; a key that changes nothing keeps it, while
    // changing the trim clears it.
    await readyCanvas();
    fireEvent.click(exportButton());
    expect(
      await screen.findByRole("link", { name: "Download clip" }),
    ).toBeTruthy();

    fireEvent.keyDown(trimHandle("end"), { key: "End" });
    expect(screen.getByRole("link", { name: "Download clip" })).toBeTruthy();

    nudge("end", -5);
    expect(screen.queryByRole("link", { name: "Download clip" })).toBeNull();
  });

  it("discards an in-flight render when the trim changes and preserves exact pause-snapped times", async () => {
    const exactResult: AnalysisResult = {
      ...RESULT,
      candidates: [
        { ...RESULT.candidates[0], start_s: 118.349, end_s: 148.625 },
      ],
    };
    let resolvePoll: ((value: Export) => void) | null = null;
    api.getResult.mockResolvedValue(exactResult);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("running"),
      created: true,
    });
    api.getExport.mockImplementation(
      () =>
        new Promise<Export>((resolve) => {
          resolvePoll = resolve;
        }),
    );

    render(<ClipEditor />);

    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());

    // Exporting without edits must submit the exact pause-snapped timestamps unrounded.
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith({
        job_id: "job_1",
        candidate_id: "c001",
        start_s: 118.349,
        end_s: 148.625,
        layout: "center_crop",
        captions: true,
        caption_style: "classic",
      }),
    );

    // Wait until polling is in flight, then change the trim before the old poll resolves.
    await vi.waitFor(() => expect(resolvePoll).not.toBeNull());
    nudge("start", -1);
    resolvePoll!(makeExport("done"));
    await new Promise((r) => setTimeout(r, 40));

    // The obsolete in-flight render must never surface a Download link under the new trim.
    expect(screen.queryByRole("link", { name: "Download clip" })).toBeNull();
  });

  it("disables captions with an (i) tip and sends captions: false when the server can't caption", async () => {
    api.getHealth.mockResolvedValue({
      ...HEALTH,
      job_runner: "pipeline",
      captions_available: false,
    });
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("done", { captions: false }),
      created: true,
    });

    render(<ClipEditor />);

    await readyCanvas();
    const captionsButton = (await screen.findByRole("button", {
      name: "Captions: Off",
    })) as HTMLButtonElement;
    expect(captionsButton.disabled).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Why captions are off" }),
    );
    expect(await screen.findByText(/uv\s+sync --extra captions/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Captions" }));
    const show = screen.getByRole("switch", { name: "Show captions" });
    expect((show as HTMLButtonElement).disabled).toBe(true);
    expect(show.getAttribute("aria-checked")).toBe("false");

    await waitForMediaLimits();
    await vi.waitFor(() => expect(exportButton().disabled).toBe(false));
    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(
        expect.objectContaining({ captions: false }),
      ),
    );
    expect(api.createExport.mock.calls[0][0].caption_style).toBeUndefined();
  });

  it("keeps captions off while /health is still pending so exports don't send captions: true prematurely", async () => {
    api.getHealth.mockReturnValue(new Promise(() => undefined));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("done", { captions: false }),
      created: true,
    });

    render(<ClipEditor />);

    const captionsButton = (await screen.findByRole("button", {
      name: "Captions: Off",
    })) as HTMLButtonElement;
    expect(captionsButton.disabled).toBe(true);

    await readyCanvas();
    await waitForMediaLimits();
    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(
        expect.objectContaining({ captions: false }),
      ),
    );
  });

  it("offers an explicit Try again on the preview for fetch_failed and keeps the edits", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockResolvedValueOnce({
        ...AVAILABLE_MEDIA,
        preview: {
          status: "unavailable",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason: "fetch_failed",
          message:
            "Preview isn't available: downloading the video failed. Trying again later may work.",
        },
      })
      .mockResolvedValueOnce({
        ...AVAILABLE_MEDIA,
        preview: {
          status: "preparing",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason: null,
          message: "Fetching the video for this moment…",
        },
      })
      .mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    expect(await screen.findByText("Download failed")).toBeTruthy();
    const retryButton = screen.getByRole("button", { name: "Try again" });
    expect(retryButton).toBeTruthy();

    // Trim before retrying to verify retry keeps the user's edits intact.
    await waitForMediaLimits();
    nudge("start", -5);
    expect(trimValue("start")).toBe(113);

    fireEvent.click(retryButton);

    expect(await screen.findByLabelText("Preview of clip 1")).toBeTruthy();
    expect(trimValue("start")).toBe(113);
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(3);
  });

  it("does not offer Try again for a permanent source_unavailable and links to local-file analysis", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue({
      job_id: "job_1",
      candidate_id: "c001",
      video_id: "9000000007",
      preview: {
        status: "unavailable",
        kind: null,
        url: null,
        media_start_s: null,
        media_end_s: null,
        reason: "source_unavailable",
        message:
          "Preview isn't available: Twitch doesn't offer this VOD's video for download.",
      },
      export: {
        status: "unavailable",
        reason: "source_unavailable",
        message:
          "Export isn't available: Twitch doesn't offer this VOD's video for download.",
        min_start_s: null,
        max_end_s: null,
        max_duration_s: null,
        layouts: [],
      },
    });

    render(<ClipEditor />);

    expect(await screen.findByText("Source unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Export is unavailable with no retry to offer, so trimming is locked without one (#180).
    expect(
      screen.getByText(
        "Trimming is unavailable while this clip can't be exported.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Try again to check/)).toBeNull();
    expect(isLocked(trimHandle("start"))).toBe(true);
    const localLink = screen.getByRole("link", {
      name: "Analyze with a local file",
    });
    expect(localLink.getAttribute("href")).toBe("/");
  });

  it("offers the Library, not the gone job's results, when the analysis no longer exists", async () => {
    const { ApiRequestError } = await import("@/lib/api/client");
    api.getResult.mockRejectedValue(
      new ApiRequestError(404, {
        code: "job_not_found",
        message: "This analysis no longer exists.",
        details: null,
      }),
    );

    render(<ClipEditor />);

    expect(
      await screen.findByRole("heading", { name: "Can't open this clip" }),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open the Library" })
        .getAttribute("href"),
    ).toBe("/library");
    expect(
      screen.getByRole("link", { name: "Analyze a VOD" }).getAttribute("href"),
    ).toBe("/");
    // The top bar's back arrow still goes back; the problem's own actions don't repeat it.
    expect(screen.queryByText("Back to results")).toBeNull();
  });

  it("recovers from media request errors and video playback errors via Try again", async () => {
    const { ApiRequestError } = await import("@/lib/api/client");
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockRejectedValueOnce(
        new ApiRequestError(500, {
          code: "internal_error",
          message: "Temporary server error loading media.",
          details: null,
        }),
      )
      .mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    // Must stop spinning and offer Try again when the initial media fetch fails.
    expect(
      await screen.findByText("Temporary server error loading media."),
    ).toBeTruthy();
    expect(screen.queryByText("Loading video preview…")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const video = await screen.findByLabelText("Preview of clip 1");
    expect(video).toBeTruthy();

    // If the browser fails to play the video element, Try again re-fetches and recovers. The
    // video goes away with the error, so the transport stops showing Pause too.
    fireEvent.play(video);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    fireEvent.error(video);
    expect(await screen.findByText("Preview playback failed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Preview of clip 1")).toBeTruthy();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(3);
  });

  it("shows the error and Try again if polling fails after an initial preparing response", async () => {
    const { ApiRequestError } = await import("@/lib/api/client");
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockResolvedValueOnce({
        ...AVAILABLE_MEDIA,
        preview: {
          status: "preparing",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason: null,
          message: "Fetching the video for this moment…",
        },
      })
      .mockRejectedValueOnce(
        new ApiRequestError(500, {
          code: "internal_error",
          message: "Media poll failed mid-fetch.",
          details: null,
        }),
      )
      .mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    expect(
      await screen.findByText("Media poll failed mid-fetch."),
    ).toBeTruthy();
    expect(
      screen.queryByText("Fetching the video for this moment…"),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Preview of clip 1")).toBeTruthy();
    expect(api.getCandidateMedia).toHaveBeenCalledTimes(3);
  });

  it("preserves exact fractional probed bounds when nudging and keeps export enabled", async () => {
    const probedMedia: CandidateMedia = {
      ...AVAILABLE_MEDIA,
      preview: {
        ...AVAILABLE_MEDIA.preview,
        media_start_s: 80,
        media_end_s: 159.96,
      },
      export: {
        ...AVAILABLE_MEDIA.export,
        min_start_s: 80,
        max_end_s: 159.96,
      },
    };
    const nearEndResult: AnalysisResult = {
      ...RESULT,
      candidates: [{ ...RESULT.candidates[0], start_s: 120, end_s: 158 }],
    };
    api.getResult.mockResolvedValue(nearEndResult);
    api.getCandidateMedia.mockResolvedValue(probedMedia);
    api.createExport.mockResolvedValue({
      export: makeExport("done", { start_s: 120, end_s: 159.96 }),
      created: true,
    });

    render(<ClipEditor />);

    await waitForMediaLimits();
    await readyCanvas();

    nudge("end", 5);
    expect(trimValue("end")).toBe(159.96);
    expect(
      (screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    expect(exportButton().disabled).toBe(false);
    fireEvent.click(exportButton());
    await vi.waitFor(() =>
      expect(api.createExport).toHaveBeenCalledWith(
        expect.objectContaining({ start_s: 120, end_s: 159.96 }),
      ),
    );

    // Even a sub-0.05 s nudge to a fractional media limit enables Reset.
    cleanup();
    window.localStorage.clear();
    const nearLimitResult: AnalysisResult = {
      ...RESULT,
      candidates: [{ ...RESULT.candidates[0], start_s: 120, end_s: 159.94 }],
    };
    api.getResult.mockResolvedValue(nearLimitResult);
    api.getCandidateMedia.mockResolvedValue(probedMedia);
    render(<ClipEditor />);
    // The handles appear with the analysis result; the probed 159.96 s limit arrives with
    // candidate media afterwards. Nudge only once the handles reach it (#171).
    await waitForMediaLimits({ start: 80, end: 159.96 });
    nudge("end", 1);
    expect(trimValue("end")).toBe(159.96);
    const resetBtn = screen.getByRole("button", {
      name: "Reset",
    }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);
    fireEvent.click(resetBtn);
    expect(trimValue("end")).toBe(159.94);
  });

  it("locks trim edits until candidate media loads, then clamps nudges to the probed limits", async () => {
    const { rememberedTrim } = await import("@/lib/job-state");
    const probedMedia: CandidateMedia = {
      ...AVAILABLE_MEDIA,
      export: { ...AVAILABLE_MEDIA.export, min_start_s: 80, max_end_s: 159.96 },
    };
    let resolveMedia: ((media: CandidateMedia) => void) | null = null;
    api.getResult.mockResolvedValue({
      ...RESULT,
      candidates: [{ ...RESULT.candidates[0], start_s: 120, end_s: 159.94 }],
    });
    api.getCandidateMedia.mockImplementation(
      () =>
        new Promise<CandidateMedia>((resolve) => {
          resolveMedia = resolve;
        }),
    );

    render(<ClipEditor />);

    await screen.findByRole("slider", { name: "Clip end" });
    await vi.waitFor(() => expect(resolveMedia).not.toBeNull());

    // While media is pending, every trim control is locked and points at the reason.
    const status = screen.getByText(
      "Loading media limits… Trimming unlocks when they arrive.",
    );
    const lockedControls = [
      ...trimControls(),
      ...["Set start to playhead", "Set end to playhead"].map((name) =>
        screen.getByRole("button", { name }),
      ),
    ];
    for (const control of lockedControls) {
      expect(isLocked(control)).toBe(true);
      expect(control.getAttribute("aria-describedby")).toBe(status.id);
    }
    // The timeline isn't asked for until it's known what to ask for.
    expect(api.getClipTimeline).not.toHaveBeenCalled();

    // A locked nudge or I/O key neither moves nor saves the trim past the real limit.
    nudge("end", 1);
    fireEvent.keyDown(window, { key: "o" });
    expect(trimValue("end")).toBe(159.94);
    expect(rememberedTrim("job_1", "c001")).toBeNull();

    resolveMedia!(probedMedia);
    await waitForMediaLimits({ start: 80, end: 159.96 });
    for (const control of lockedControls) {
      expect(isLocked(control)).toBe(false);
      expect(control.getAttribute("aria-describedby")).toBeNull();
    }
    // The timeline is asked for the trim handles' reach.
    expect(api.getClipTimeline).toHaveBeenCalledWith("job_1", "c001", {
      start_s: 80,
      end_s: 159.96,
    });
    nudge("end", 1);
    expect(trimValue("end")).toBe(159.96);
  });

  it("explains why trimming is unavailable when the media request fails and unlocks after Try again", async () => {
    const { ApiRequestError } = await import("@/lib/api/client");
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockRejectedValueOnce(
        new ApiRequestError(500, {
          code: "internal_error",
          message: "Temporary server error loading media.",
          details: null,
        }),
      )
      .mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    expect(
      await screen.findByText("Temporary server error loading media."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Trimming is unavailable because the media limits couldn't be loaded. Use Try again on the preview to load them.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Trimming and export are paused until the media limits load. Try again to load them.",
      ),
    ).toBeTruthy();
    expect(isLocked(trimHandle("start"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitForMediaLimits({ start: 88, end: 178 });
    expect(screen.queryByText(/Trimming is unavailable/)).toBeNull();
  });

  it("locks every trim control, playhead buttons included, while export is unavailable (#180)", async () => {
    const { rememberedTrim } = await import("@/lib/job-state");
    api.getResult.mockResolvedValue(RESULT);
    // The preview plays, but export is unavailable, so the contract sends null limits.
    api.getCandidateMedia.mockResolvedValue({
      ...AVAILABLE_MEDIA,
      export: UNAVAILABLE_EXPORT,
    });

    render(<ClipEditor />);

    expect(await screen.findByLabelText("Preview of clip 1")).toBeTruthy();
    const status = await screen.findByText(
      "Trimming is unavailable while this clip can't be exported.",
    );
    // No Try again on the preview here, so the status line doesn't mention one.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    const lockedControls = [
      ...trimControls(),
      ...["Set start to playhead", "Set end to playhead", "Reset"].map(
        (name) => screen.getByRole("button", { name }) as HTMLButtonElement,
      ),
    ];
    for (const control of lockedControls) {
      expect(isLocked(control)).toBe(true);
      // Reset's tooltip describes it too ("Reset trim, layout, captions and framing").
      expect(control.getAttribute("aria-describedby")?.split(" ")).toContain(
        status.id,
      );
    }
    // Playing doesn't edit the trim, so it stays usable.
    expect(
      (
        screen.getByRole("button", {
          name: "Play selection",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);

    nudge("end", 5);
    fireEvent.click(
      screen.getByRole("button", { name: "Set end to playhead" }),
    );
    fireEvent.keyDown(window, { key: "i" });
    expect(trimValue("end")).toBe(148);
    expect(trimValue("start")).toBe(118);
    expect(rememberedTrim("job_1", "c001")).toBeNull();
  });

  it("never saves a trim against made-up bounds while export is unavailable and unlocks once it's available (#180)", async () => {
    const { rememberedTrim } = await import("@/lib/job-state");
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia
      .mockResolvedValueOnce({
        ...AVAILABLE_MEDIA,
        preview: {
          status: "unavailable",
          kind: null,
          url: null,
          media_start_s: null,
          media_end_s: null,
          reason: "fetch_failed",
          message:
            "Preview isn't available: downloading the video failed. Trying again later may work.",
        },
        export: UNAVAILABLE_EXPORT,
      })
      .mockResolvedValue({
        ...AVAILABLE_MEDIA,
        export: { ...AVAILABLE_MEDIA.export, max_end_s: 148.5 },
      });

    render(<ClipEditor />);

    const status = await screen.findByText(
      "Trimming is unavailable while this clip can't be exported. Use Try again on the preview to check again.",
    );
    expect(
      screen.getByText(
        "Trimming and export are paused while this clip can't be exported. Try again to check.",
      ),
    ).toBeTruthy();
    for (const control of trimControls()) {
      expect(isLocked(control)).toBe(true);
      expect(control.getAttribute("aria-describedby")).toBe(status.id);
    }

    // The #180 repro: before the fix this nudge clamped only to the VOD's length (360 s) and
    // saved 149 s, past the real 148.5 s limit that arrives after the retry.
    nudge("end", 1);
    expect(trimValue("end")).toBe(148);
    expect(rememberedTrim("job_1", "c001")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitForMediaLimits({ start: 88, end: 148.5 });
    expect(screen.queryByText(/Trimming is unavailable/)).toBeNull();
    for (const control of trimControls()) {
      expect(isLocked(control)).toBe(false);
      expect(control.getAttribute("aria-describedby")).toBeNull();
    }
    nudge("end", 1);
    expect(trimValue("end")).toBe(148.5);
    expect(rememberedTrim("job_1", "c001")).toEqual({
      start_s: 118,
      end_s: 148.5,
    });
  });

  it("enforces the 0.5 s minimum for handle moves and short initial candidates", async () => {
    const shortResult: AnalysisResult = {
      ...RESULT,
      candidates: [{ ...RESULT.candidates[0], start_s: 120, end_s: 120.1 }],
    };
    api.getResult.mockResolvedValue(shortResult);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    expect(await screen.findByText(/at least 0\.5 seconds/)).toBeTruthy();
    expect(exportButton().disabled).toBe(true);
    await waitForMediaLimits();
    await readyCanvas();

    // Moving the end handle by a tenth lengthens the 0.1 s selection to 0.5 s and enables export.
    fireEvent.keyDown(trimHandle("end"), { key: "ArrowRight" });
    expect(trimValue("end")).toBe(120.5);
    expect(screen.queryByText(/at least 0\.5 seconds/)).toBeNull();
    expect(exportButton().disabled).toBe(false);
  });

  it("persists edited trims in shared job state, restores them on reopen, and clears on reset", async () => {
    const { rememberedTrim } = await import("@/lib/job-state");
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    const { unmount } = render(<ClipEditor />);
    await waitForMediaLimits();

    nudge("start", -5);
    expect(trimValue("start")).toBe(113);
    expect(rememberedTrim("job_1", "c001")).toEqual({
      start_s: 113,
      end_s: 148,
    });

    // Reopening the clip editor restores the saved trim.
    unmount();
    render(<ClipEditor />);
    await waitForMediaLimits();
    expect(trimValue("start")).toBe(113);

    // Resetting restores original candidate bounds and clears the saved trim.
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(trimValue("start")).toBe(118);
    expect(rememberedTrim("job_1", "c001")).toBeNull();
  });

  it("resets the layout, captions and framing along with the trim", async () => {
    api.getJob.mockResolvedValue(makeJob(jobOptions({ layout: "stacked" })));
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.getFraming.mockResolvedValue(FRAMING_READY);

    render(<ClipEditor />);
    const canvas = await readyCanvas();
    await waitForMediaLimits();
    const reset = screen.getByRole("button", {
      name: "Reset",
    }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);

    await pickLayout("Screen share");
    fireEvent.click(screen.getByRole("button", { name: "Crop" }));
    fireEvent.keyDown(screen.getByRole("group", { name: "Facecam box" }), {
      key: "ArrowLeft",
    });
    expect(reset.disabled).toBe(false);

    fireEvent.click(reset);
    expect(canvas.getAttribute("data-layout")).toBe("stacked");
    expect(screen.queryByTestId("crop-frame")).toBeNull();
    expect(reset.disabled).toBe(true);
  });

  it("puts the clip's rank and title in the top bar with the reason behind an (i)", async () => {
    const richResult: AnalysisResult = {
      ...RESULT,
      schema_version: "1.1",
      candidates: [
        {
          ...RESULT.candidates[0],
          title: "Loud audio & laughing chat",
          reason:
            "Chat jumped to 6× its usual rate with lots of laugh reactions; loudest moment of the stream; 3 viewer clips",
          signal_details: [
            {
              kind: "chat_rate",
              label: "Chat rate",
              detail: "6× usual stream rate (z=3.4)",
            },
            {
              kind: "pause_snap",
              label: "Speech boundaries",
              detail: "Start and end aligned to speech pauses",
            },
          ],
          display_score: 75,
        },
      ],
    };
    api.getResult.mockResolvedValue(richResult);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);

    render(<ClipEditor />);

    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.textContent).toBe("#1Loud audio & laughing chat");
    // The moment's own fixed-scale score (#303), as on the results page.
    expect(screen.getByTestId("clip-score").textContent).toBe("Score 75");
    expect(screen.queryByText("6× usual stream rate (z=3.4)")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Why this moment" }));
    const tip = await screen.findByRole("dialog", { name: "Why this moment" });
    expect(
      within(tip).getByText(
        "Chat jumped to 6× its usual rate with lots of laugh reactions; loudest moment of the stream; 3 viewer clips",
      ),
    ).toBeTruthy();
    expect(within(tip).getByText("Chat rate")).toBeTruthy();
    expect(within(tip).getByText("6× usual stream rate (z=3.4)")).toBeTruthy();
    expect(within(tip).getByText("Speech boundaries")).toBeTruthy();
  });

  it("cancels the export poll's pending wait when it unmounts (#254)", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    api.createExport.mockResolvedValue({
      export: makeExport("running"),
      created: true,
    });
    api.getExport.mockResolvedValue(makeExport("running"));

    const { unmount } = render(<ClipEditor />);
    await waitForMediaLimits();
    await readyCanvas();
    fireEvent.click(exportButton());
    // Every mount makes one waiter; the export loop waits on it between polls.
    await vi.waitFor(() =>
      expect(waiters.some((waiter) => waiter.wait.mock.calls.length > 0)).toBe(
        true,
      ),
    );
    const waiter = waiters.find((w) => w.wait.mock.calls.length > 0)!;
    unmount();

    expect(waiter.cancelAll).toHaveBeenCalled();
    const polls = api.getExport.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(api.getExport.mock.calls.length).toBe(polls);
  });

  it("resumes an export cut off while the create request is still in flight", async () => {
    api.getResult.mockResolvedValue(RESULT);
    api.getCandidateMedia.mockResolvedValue(AVAILABLE_MEDIA);
    let finishCreate:
      ((value: { export: Export; created: boolean }) => void) | undefined;
    api.createExport
      .mockImplementationOnce(
        () =>
          new Promise<{ export: Export; created: boolean }>((resolve) => {
            finishCreate = resolve;
          }),
      )
      .mockResolvedValue({ export: makeExport("queued"), created: false });
    api.getExport.mockResolvedValue(makeExport("done"));

    function Page({ mode }: { mode: "visible" | "hidden" }) {
      return (
        <Activity mode={mode}>
          <ClipEditor />
        </Activity>
      );
    }
    const view = render(<Page mode="visible" />);
    await waitForMediaLimits();
    await readyCanvas();

    fireEvent.click(exportButton());
    await vi.waitFor(() => expect(api.createExport).toHaveBeenCalledTimes(1));

    // Leave while the create request is still unanswered; it answers while the page is hidden.
    view.rerender(<Page mode="hidden" />);
    await act(async () => {
      finishCreate?.({ export: makeExport("queued"), created: true });
      await Promise.resolve();
    });
    view.rerender(<Page mode="visible" />);

    expect(
      await screen.findByRole(
        "link",
        { name: "Download clip" },
        { timeout: 700 },
      ),
    ).toBeTruthy();
  });
});

describe("facecamNote", () => {
  it("says where the box starts, and when the facecam is remembered or the clip is framed in parts", () => {
    expect(facecamNote({ status: "ready", framing: FRAMING_READY })).toBe(
      "The facecam box starts where the facecam was detected.",
    );
    expect(
      facecamNote({
        status: "ready",
        framing: { ...FRAMING_READY, facecam_remembered: "vod" },
      }),
    ).toBe(
      "The facecam box starts where the facecam was detected. It's where this stream's facecam usually sits.",
    );
    expect(
      facecamNote({
        status: "ready",
        framing: {
          ...FRAMING_READY,
          facecam_remembered: "channel",
          parts: [
            { start_s: 118, end_s: 130, kind: "facecam" },
            { start_s: 130, end_s: 148, kind: "full_camera" },
          ],
        },
      }),
    ).toBe(
      "The facecam box starts where the facecam was detected. It's where this channel's facecam sat in earlier streams. Split facecam frames this clip in 2 parts, as the camera changes.",
    );
    expect(facecamNote({ status: "loading" })).toMatch(/bottom-left corner/);
  });
});
