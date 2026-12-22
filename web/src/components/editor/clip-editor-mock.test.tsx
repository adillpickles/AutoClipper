// @vitest-environment jsdom

// The clip editor against the in-browser mock server (§ 11): the export it sends carries the
// layout, the crop boxes the user moved and the caption style, and the mock accepts and echoes
// them. An untouched clip sends no boxes, so it reuses the clip's automatic export.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ClipEditor } from "@/components/editor/clip-editor";
import type { ApiClient } from "@/lib/api/client";
import { rememberedTrim } from "@/lib/job-state";
import {
  createMockClient,
  MOCK_FACE,
  MOCK_FACECAM,
  MOCK_SCREENSHARE_FALLBACK_NOTE,
  MOCK_STACKED_FALLBACK_NOTE,
  MOCK_RENDER_STEP_MS,
  resetMockStore,
  STACKED_FACECAM_FRACTION,
} from "@/lib/api/mock";
import type { Export } from "@/lib/api/types";
import { facecamPaneAspect, paneVideoPlacement, toRatio } from "@/lib/crop";

const state = vi.hoisted(() => ({
  client: null as ApiClient | null,
  params: { jobId: "", candidateId: "" },
  search: "",
}));

vi.mock("next/navigation", () => ({
  useParams: () => state.params,
  useSearchParams: () => new URLSearchParams(state.search),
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

vi.mock("@/components/shell/shell-status", () => ({
  ShellStatus: () => null,
}));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => state.client,
}));

let now = Date.UTC(2026, 10, 29, 12, 0, 0);

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetMockStore();
  now = Date.UTC(2026, 10, 29, 12, 0, 0);
  state.client = createMockClient(() => now);
  state.search = "";
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The timeline's trim handles unlock once the export limits have loaded. */
async function waitForTrimLimits() {
  await vi.waitFor(() =>
    expect(
      screen
        .getByRole("slider", { name: "Clip start" })
        .getAttribute("aria-disabled"),
    ).toBeNull(),
  );
}

it("exports the chosen layout, crop boxes and caption style, which the mock accepts and echoes", async () => {
  const client = state.client!;
  const { job } = await client.createJob({
    vod: "9000000001",
    layout: "screenshare",
    caption_style: "boxed",
    captions: true,
  });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const candidate = result.candidates[0];
  state.params = { jobId: job.job_id, candidateId: candidate.candidate_id };
  const createExport = vi.spyOn(client, "createExport");

  render(<ClipEditor />);

  // The job's options and the mock's framing pick the starting look.
  await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  const canvas = screen.getByTestId("editor-canvas");
  expect(canvas.getAttribute("data-layout")).toBe("screenshare");
  expect(screen.getByRole("button", { name: "Captions: Boxed" })).toBeTruthy();
  await waitForTrimLimits();

  // Move the facecam box 5 % right, and shrink the screen box once.
  fireEvent.click(screen.getByRole("button", { name: "Crop" }));
  const facecam = screen.getByRole("group", { name: "Facecam box" });
  fireEvent.keyDown(facecam, { key: "ArrowRight", shiftKey: true });
  const screenBox = screen.getByRole("group", { name: "Screen box" });
  fireEvent.keyDown(screenBox, { key: "-" });

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await vi.waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
  const request = createExport.mock.calls[0][0];
  const { export: echoed } = (await createExport.mock.results[0].value) as {
    export: Export;
  };

  expect(request.layout).toBe("screenshare");
  expect(request.caption_style).toBe("boxed");
  expect(request.captions).toBe(true);
  expect(request.facecam_crop).toEqual({
    ...MOCK_FACECAM,
    x: MOCK_FACECAM.x + 0.05,
  });
  // The screen box keeps the frame's own shape, centred.
  expect(request.crop!.w).toBeLessThan(1);
  expect(request.crop!.w).toBeCloseTo(request.crop!.h, 3);
  expect(request.crop!.x).toBeCloseTo((1 - request.crop!.w) / 2, 3);

  expect(echoed).toMatchObject({
    layout: "screenshare",
    caption_style: "boxed",
    crop: request.crop,
    facecam_crop: request.facecam_crop,
  });

  // The mock renders it in a few steps; the download and Share appear in the top bar.
  expect(
    await screen.findByRole("progressbar", { name: "Exporting the clip" }),
  ).toBeTruthy();
  now += 10 * MOCK_RENDER_STEP_MS;
  const download = await screen.findByRole("link", { name: "Download clip" });
  expect(download.getAttribute("href")).toBeTruthy();
  // The moved facecam box is the facecam's region, so the mock renders Screen share as asked,
  // with no fallback note under the canvas.
  expect(screen.queryByText(MOCK_SCREENSHARE_FALLBACK_NOTE)).toBeNull();
});

it("exports an untouched clip without crop boxes, reusing its automatic export", async () => {
  const client = state.client!;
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
  // The clip's automatic export: the server's own framing, so no boxes.
  const { export: automatic } = await client.createExport({
    job_id: job.job_id,
    candidate_id: candidate.candidate_id,
    start_s: candidate.start_s,
    end_s: candidate.end_s,
    layout: "center_crop",
    captions: true,
    caption_style: "classic",
  });
  const createExport = vi.spyOn(client, "createExport");

  render(<ClipEditor />);
  await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  expect(screen.getByTestId("editor-canvas").getAttribute("data-layout")).toBe(
    "center_crop",
  );
  await waitForTrimLimits();

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await vi.waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
  const request = createExport.mock.calls[0][0];
  expect(request).not.toHaveProperty("crop");
  expect(request).not.toHaveProperty("facecam_crop");
  // The mock answers as the server does for a match (200, `created: false`).
  const reply = (await createExport.mock.results[0].value) as {
    export: Export;
    created: boolean;
  };
  expect(reply.created).toBe(false);
  expect(reply.export.export_id).toBe(automatic.export_id);
});

it("leaves an untouched Split facecam export's framing to the server, fallback note and all", async () => {
  const client = state.client!;
  const { job } = await client.createJob({
    vod: "9000000001",
    layout: "stacked",
    caption_style: "classic",
    captions: true,
  });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const candidate = result.candidates[0];
  state.params = { jobId: job.job_id, candidateId: candidate.candidate_id };
  const createExport = vi.spyOn(client, "createExport");

  render(<ClipEditor />);
  await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  expect(screen.getByTestId("editor-canvas").getAttribute("data-layout")).toBe(
    "stacked",
  );
  await waitForTrimLimits();

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await vi.waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
  const request = createExport.mock.calls[0][0];
  expect(request.layout).toBe("stacked");
  expect(request).not.toHaveProperty("crop");
  expect(request).not.toHaveProperty("facecam_crop");

  // The mock's sample video has no facecam, so its render falls back and says so.
  await screen.findByRole("progressbar", { name: "Exporting the clip" });
  now += 10 * MOCK_RENDER_STEP_MS;
  await screen.findByRole("link", { name: "Download clip" });
  expect(await screen.findByText(MOCK_STACKED_FALLBACK_NOTE)).toBeTruthy();
});

it("trims the Split facecam pane around the mock's face, where the server's render puts it", async () => {
  const client = state.client!;
  const { job } = await client.createJob({
    vod: "9000000001",
    layout: "stacked",
    caption_style: "classic",
    captions: true,
  });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const candidate = result.candidates[0];
  state.params = { jobId: job.job_id, candidateId: candidate.candidate_id };
  const framing = await client.getFraming(job.job_id, candidate.candidate_id);
  expect(framing.face).toEqual(MOCK_FACE);

  render(<ClipEditor />);
  await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  const source = { width: 1920, height: 1080 };
  const ratio = toRatio(
    facecamPaneAspect("stacked", source, STACKED_FACECAM_FRACTION)!,
    source,
  );
  const video = screen.getByTestId("facecam-pane").querySelector("video")!;
  const faced = paneVideoPlacement(MOCK_FACECAM, ratio, MOCK_FACE);
  const centred = paneVideoPlacement(MOCK_FACECAM, ratio);
  // The face sits in the webcam's upper middle, so the pane shows the box's top, not its middle.
  expect(parseFloat(video.style.top)).toBeCloseTo(parseFloat(faced.top), 2);
  expect(parseFloat(faced.top)).toBeGreaterThan(parseFloat(centred.top) + 5);
});

it("exports an untouched clip of a job with caption colours as its automatic render, colours and all", async () => {
  const client = state.client!;
  const captionOptions = {
    text_color: "#4ADE80",
    stroke_color: null,
    highlight_color: "#F472B6",
    placement: "top" as const,
  };
  const { job } = await client.createJob({
    vod: "9000000001",
    layout: "center_crop",
    caption_style: "karaoke",
    captions: true,
    caption_options: captionOptions,
  });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const candidate = result.candidates[0];
  state.params = { jobId: job.job_id, candidateId: candidate.candidate_id };
  // The clip's automatic export: the job's style and caption options (§ 6.1a).
  const { export: automatic } = await client.createExport({
    job_id: job.job_id,
    candidate_id: candidate.candidate_id,
    start_s: candidate.start_s,
    end_s: candidate.end_s,
    layout: "center_crop",
    captions: true,
    caption_style: "karaoke",
    caption_options: captionOptions,
  });
  const createExport = vi.spyOn(client, "createExport");

  render(<ClipEditor />);
  await screen.findByLabelText(`Preview of clip ${candidate.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  await waitForTrimLimits();

  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await vi.waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
  expect(createExport.mock.calls[0][0].caption_options).toEqual(captionOptions);
  // No new render: the mock answers with the automatic one (200, `created: false`).
  const reply = (await createExport.mock.results[0].value) as {
    export: Export;
    created: boolean;
  };
  expect(reply.created).toBe(false);
  expect(reply.export.export_id).toBe(automatic.export_id);
  expect(reply.export.caption_options).toEqual({
    ...captionOptions,
    placement_y: null,
  });
});

it("opens from highlights with Back to highlights and the picked clips switcher, saving trims", async () => {
  const client = state.client!;
  const { job } = await client.createJob({ vod: "9000000001" });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const first = result.candidates[0];
  const second = result.candidates[1];
  state.params = { jobId: job.job_id, candidateId: first.candidate_id };
  state.search = `from=highlights&clips=${second.candidate_id},${first.candidate_id},${second.candidate_id}`;

  render(<ClipEditor />);
  await screen.findByLabelText(`Preview of clip ${first.rank}`);
  await vi.waitFor(() =>
    expect(screen.queryByTestId("framing-skeleton")).toBeNull(),
  );
  // The arrow and the main button both go back; there's nothing here but the trim.
  expect(
    screen
      .getAllByRole("link", { name: "Back to highlights" })
      .map((link) => link.getAttribute("href")),
  ).toEqual(Array(2).fill(`/jobs/${job.job_id}/results?highlights=1`));
  for (const name of [/^Layout/, /^Crop/, /^Captions/, "Export"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
  // A highlights video plays the stream's own frame, without the clip's layout or captions.
  expect(screen.getByTestId("editor-canvas").dataset.layout).toBe("source");
  expect(screen.queryByTestId("caption-sample")).toBeNull();

  const nav = screen.getByRole("navigation", { name: "Picked clips" });
  expect(within(nav).getByText("Picked clips")).toBeTruthy();
  const links = within(nav).getAllByRole("link");
  // The picked list is kept in order, duplicate entries and positions included.
  expect(links).toHaveLength(3);
  expect(links[0].getAttribute("aria-label")).toContain(
    `Edit picked clip #${second.rank}:`,
  );
  const href = new URL(links[0].getAttribute("href") ?? "", "http://localhost");
  expect(href.pathname).toBe(
    `/jobs/${job.job_id}/results/${second.candidate_id}`,
  );
  expect(href.searchParams.get("from")).toBe("highlights");
  expect(href.searchParams.get("clips")).toBe(
    `${second.candidate_id},${first.candidate_id},${second.candidate_id}`,
  );
  expect(links[1].getAttribute("aria-current")).toBe("page");
  expect(links[2].getAttribute("aria-label")).toContain(
    `Edit picked clip #${second.rank}:`,
  );

  await waitForTrimLimits();
  const end = screen.getByRole("slider", { name: "Clip end" });
  const before = Number(end.getAttribute("aria-valuenow"));
  fireEvent.keyDown(end, { key: "ArrowRight", shiftKey: true });
  expect(rememberedTrim(job.job_id, first.candidate_id)).not.toBeNull();
  expect(rememberedTrim(job.job_id, first.candidate_id)?.end_s).toBeGreaterThan(
    before,
  );
});
