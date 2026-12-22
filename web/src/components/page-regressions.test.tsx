// @vitest-environment jsdom

// Regression tests that need a whole page: exports resuming, missing results, filters in the
// URL, previews still being prepared, the highlights order and a VOD already being analyzed.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClipEditor } from "@/components/editor/clip-editor";
import { sequenceFor } from "@/components/highlights-dialog";
import { LibraryView } from "@/components/library-view";
import { useClipExports } from "@/components/results/use-clip-exports";
import { ResultsScreen } from "@/components/results-screen";
import { SetupView } from "@/components/setup/setup-view";
import { ApiRequestError } from "@/lib/api/errors";
import {
  createMockClient,
  MOCK_RENDER_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import type {
  AnalysisResult,
  Candidate,
  CandidateMedia,
  JobOptions,
} from "@/lib/api/types";
import { makeJob, makeSummary } from "@/test/results-page";

const state = vi.hoisted(() => ({
  client: null as unknown,
  params: {} as Record<string, string>,
  searchParams: new URLSearchParams(),
  pathname: "/",
}));

vi.mock("next/navigation", () => ({
  useParams: () => state.params,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => state.searchParams,
  usePathname: () => state.pathname,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} onClick={(event) => event.preventDefault()} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/shell/shell-status", () => ({ ShellStatus: () => null }));

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>();
  return {
    ...actual,
    POLL_INTERVAL_MS: 20,
    getApiClient: () => state.client,
  };
});

const HEALTH = {
  status: "ok",
  schema_version: "1.2",
  job_runner: "pipeline",
  captions_available: true,
  layouts: [
    "stacked",
    "center_crop",
    "configured_region",
    "fit",
    "screenshare",
  ],
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  caption_options: true,
} as const;

const PROFILE_SETTINGS = {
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
  ],
  default_profile_id: "clips",
};

const CANDIDATE: Candidate = {
  candidate_id: "c001",
  rank: 1,
  score: 3.42,
  start_s: 118,
  end_s: 148,
  source: "both",
  n_viewer_clips: 3,
  top_signals: [],
  title: "Synthetic moment",
  reason: "The chat and audio spiked at once",
  signal_details: [],
  display_score: 75,
  grades: {
    chat: { grade: "A", note: "Busy chat" },
    audio: { grade: "B", note: "Loud audio" },
    viewer_clips: { grade: "B", note: "A few clips" },
  },
};

const RESULT: AnalysisResult = {
  schema_version: "1.1",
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
  candidates: [CANDIDATE],
};

const ALL_OUTPUTS_OFF: JobOptions = {
  range_start_s: null,
  range_end_s: null,
  clip_length: "auto",
  outputs: { clips: false, highlights: false },
  layout: null,
  caption_style: null,
  captions: null,
  caption_options: null,
};

function media(
  candidateId: string,
  overrides: {
    preview?: Partial<CandidateMedia["preview"]>;
    export?: Partial<CandidateMedia["export"]>;
  } = {},
): CandidateMedia {
  return {
    job_id: "job_1",
    candidate_id: candidateId,
    video_id: "9000000001",
    preview: {
      status: "available",
      kind: "video_file",
      url: "/api/v1/media/med_1",
      media_start_s: 0,
      media_end_s: 360,
      reason: null,
      message: null,
      ...overrides.preview,
    },
    export: {
      status: "available",
      reason: null,
      message: null,
      min_start_s: 0,
      max_end_s: 360,
      max_duration_s: 90,
      layouts: ["center_crop"],
      ...overrides.export,
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  state.params = {};
  state.searchParams = new URLSearchParams();
  state.pathname = "/";
  resetMockStore();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("whole-page regressions", () => {
  it("clip editor: an export poll cut off when the page is hidden resumes when it is shown", async () => {
    let now = Date.UTC(2026, 10, 29, 12, 0, 0);
    const client = createMockClient(() => now);
    state.client = client;
    const { job } = await client.createJob({
      vod: "9000000001",
      layout: "center_crop",
      caption_style: "classic",
      captions: true,
    });
    now += 10 * 60_000;
    const result = await client.getResult(job.job_id);
    const candidate = result.candidates[0];
    state.params = { jobId: job.job_id, candidateId: candidate.candidate_id };

    function Page({ mode }: { mode: "visible" | "hidden" }) {
      return (
        <Activity mode={mode}>
          <ClipEditor />
        </Activity>
      );
    }

    const view = render(<Page mode="visible" />);
    await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
    await waitFor(() =>
      expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("slider", { name: "Clip start" })
          .getAttribute("aria-disabled"),
      ).toBeNull(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(
      await screen.findByRole("progressbar", {
        name: "Exporting the clip",
      }),
    ).toBeTruthy();

    // Leave the editor (the page stays mounted hidden, as Next keeps it), let the mock render
    // finish meanwhile, then come back to the editor.
    view.rerender(<Page mode="hidden" />);
    now += 10 * MOCK_RENDER_STEP_MS;
    view.rerender(<Page mode="visible" />);

    expect(
      await screen.findByRole(
        "link",
        { name: "Download clip" },
        { timeout: 500 },
      ),
    ).toBeTruthy();
  });

  it("results: a missing saved result file is not reported as a deleted analysis", async () => {
    state.params = { jobId: "job_1" };
    state.searchParams = new URLSearchParams();
    window.history.replaceState(null, "", "/jobs/job_1/results");
    const client = {
      getJob: vi.fn().mockResolvedValue(
        makeJob({
          job_id: "job_1",
          state: "done",
          options: { ...ALL_OUTPUTS_OFF },
        }),
      ),
      getJobStatuses: vi.fn().mockResolvedValue([
        makeSummary({
          job_id: "job_1",
          state: "done",
          result_available: false,
        }),
      ]),
      getResult: vi.fn().mockRejectedValue(
        new ApiRequestError(404, {
          code: "result_file_missing",
          message:
            "The saved result for this analysis is missing from disk. Analyze the VOD again.",
          details: null,
        }),
      ),
      resolveUrl: (url: string) => url,
    };
    state.client = client;

    render(<ResultsScreen />);
    await waitFor(() => expect(client.getResult).toHaveBeenCalled());
    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.textContent).not.toBe("Analysis not found");
    expect(screen.getByText(/saved result.*missing/i)).toBeTruthy();
  });

  it("library: switching to By channel drops the channel filter from the URL", async () => {
    const row = makeSummary({
      job_id: "job_1",
      title: "Stream 1",
      broadcaster_id: "1",
      broadcaster_login: "user_001",
      broadcaster_display_name: "user_001",
      profile_image_url: null,
    });
    const rows = [row];
    const client = {
      listJobs: vi.fn(async (params?: Record<string, unknown>) => {
        if (params?.limit === 1) {
          const filtered = params?.state
            ? rows.filter((item) => item.state === params.state)
            : rows;
          return {
            items: filtered.slice(0, 1),
            total: filtered.length,
            limit: 1,
            offset: 0,
            has_more: false,
            next_cursor: null,
          };
        }
        return {
          items: rows,
          total: rows.length,
          limit: 20,
          offset: 0,
          has_more: false,
          next_cursor: null,
        };
      }),
      listJobChannels: vi.fn().mockResolvedValue({
        items: [
          {
            key: "1",
            channel: "user_001",
            broadcaster_id: "1",
            broadcaster_login: "user_001",
            broadcaster_display_name: "user_001",
            profile_image_url: null,
            vod_count: 1,
            latest_created_at: row.created_at,
            jobs: rows,
          },
        ],
        total: 1,
      }),
      getJobStatuses: vi.fn().mockResolvedValue([]),
      deleteJob: vi.fn(),
      reanalyzeJob: vi.fn(),
      getJob: vi.fn(),
      resolveUrl: (url: string) => url,
    };
    state.client = client;
    state.pathname = "/library";
    state.searchParams = new URLSearchParams("channel=user_001");
    window.history.replaceState(null, "", "/library?channel=user_001");

    render(<LibraryView />);
    expect(await screen.findByText("Stream 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "By channel" }));
    await waitFor(() => expect(client.listJobChannels).toHaveBeenCalled());

    expect(
      new URLSearchParams(window.location.search).get("channel"),
    ).toBeNull();
  });

  it("results: an idle clip polls its preview media again while it is preparing", async () => {
    let calls = 0;
    const client = {
      getHealth: vi.fn().mockResolvedValue(HEALTH),
      getCandidateMedia: vi.fn(async (jobId: string, candidateId: string) => {
        calls += 1;
        return calls === 1
          ? media(candidateId, {
              preview: {
                status: "preparing",
                kind: null,
                url: null,
                media_start_s: null,
                media_end_s: null,
                message: "Fetching the video for this moment…",
              },
            })
          : media(candidateId);
      }),
      resolveUrl: (url: string) => url,
    };
    state.client = client;

    function Probe() {
      const { clips } = useClipExports("job_1", RESULT, ALL_OUTPUTS_OFF);
      const clip = clips.c001;
      return (
        <p data-testid="probe">
          {clip?.kind === "idle"
            ? (clip.preview?.url ?? "no-frame")
            : (clip?.kind ?? "none")}
        </p>
      );
    }

    render(<Probe />);
    await waitFor(() =>
      expect(client.getCandidateMedia).toHaveBeenCalledTimes(1),
    );
    // POLL_INTERVAL_MS is 20 ms here: a polling client asks again several times by now.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(client.getCandidateMedia.mock.calls.length).toBeGreaterThanOrEqual(
      2,
    );
    expect(screen.getByTestId("probe").textContent).toBe("/api/v1/media/med_1");
  });

  it("highlights dialog: the chronological preview orders equal starts by end, then rank", () => {
    const first: Candidate = {
      ...CANDIDATE,
      candidate_id: "c001",
      rank: 1,
      start_s: 10,
      end_s: 30,
    };
    const second: Candidate = {
      ...CANDIDATE,
      candidate_id: "c002",
      rank: 2,
      start_s: 10,
      end_s: 20,
    };
    const trims = {
      c001: { checked: true, start_s: 10, end_s: 30 },
      c002: { checked: true, start_s: 10, end_s: 20 },
    };
    const order = sequenceFor([first, second], trims, "chronological").map(
      (item) => item.candidate_id,
    );
    // Contract § 7.1: chronological is start_s, then end_s, then rank.
    expect(order).toEqual(["c002", "c001"]);
  });

  it("setup: a VOD with an active analysis links to that analysis's progress", async () => {
    state.pathname = "/new";
    state.searchParams = new URLSearchParams("vod=9000000001&profile=clips");
    window.history.replaceState(null, "", "/new?vod=9000000001&profile=clips");
    const client = {
      getHealth: vi.fn().mockResolvedValue(HEALTH),
      getProfiles: vi.fn().mockResolvedValue(PROFILE_SETTINGS),
      lookupVod: vi.fn().mockResolvedValue({
        video_id: "9000000001",
        title: "Synthetic stream 1",
        broadcaster_id: "9100000001",
        broadcaster_login: "user_001",
        broadcaster_display_name: "user_001",
        profile_image_url: null,
        created_at: "2026-11-12T18:00:00Z",
        duration_s: 360,
        thumbnail_url: null,
        existing_job_id: null,
        existing_job_finished_at: null,
        active_job_id: "job_active",
      }),
      listJobs: vi.fn().mockResolvedValue({
        items: [],
        total: 0,
        limit: 50,
        offset: 0,
        has_more: false,
        next_cursor: null,
      }),
      resolveUrl: (url: string) => url,
    };
    state.client = client;

    const { container } = render(<SetupView />);
    await screen.findByRole("heading", {
      level: 1,
      name: "Synthetic stream 1",
    });
    expect(
      container.querySelector('a[href*="/jobs/job_active/results"]'),
    ).not.toBeNull();
  });
});
