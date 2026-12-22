// @vitest-environment jsdom

// The highlights dialog against the in-browser mock server (§ 11): for a job with caption
// colours, its default request is the job's automatic highlights video, so the mock hands that
// video back instead of rendering a second, unstyled one.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { HighlightsDialog } from "@/components/highlights-dialog";
import type { ApiClient } from "@/lib/api/client";
import { createMockClient, resetMockStore } from "@/lib/api/mock";
import type { HighlightsVideo } from "@/lib/api/types";
import {
  automaticHighlightsRequest,
  automaticLook,
} from "@/lib/automatic-outputs";

const router = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

const state = vi.hoisted(() => ({ client: null as ApiClient | null }));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => state.client,
}));

let now = Date.UTC(2026, 10, 29, 12, 0, 0);

beforeEach(() => {
  window.localStorage.clear();
  resetMockStore();
  now = Date.UTC(2026, 10, 29, 12, 0, 0);
  state.client = createMockClient(() => now);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("asks for the automatic video of a job with caption colours, and gets it back", async () => {
  const client = state.client!;
  const captionOptions = {
    text_color: "#4ADE80",
    stroke_color: "#000080",
    highlight_color: null,
    placement: "center" as const,
  };
  const { job } = await client.createJob({
    vod: "9000000001",
    outputs: { clips: true, highlights: true },
    caption_style: "karaoke",
    captions: true,
    caption_options: captionOptions,
  });
  now += 10 * 60_000;
  const result = await client.getResult(job.job_id);
  const candidates = result.candidates.slice(0, 10);
  const look = automaticLook(job.options, true, [
    "classic",
    "bold",
    "karaoke",
    "boxed",
    "minimal",
  ]);
  expect(look.caption_options).toEqual({
    ...captionOptions,
    stroke_color: "#000080",
  });
  // The job's automatic video (§ 6.1a).
  const request = automaticHighlightsRequest(
    job.job_id,
    candidates,
    () => undefined,
    look,
  )!;
  const { highlights: automatic } = await client.createHighlights(request);
  const createHighlights = vi.spyOn(client, "createHighlights");

  render(
    <HighlightsDialog
      jobId={job.job_id}
      videoId={job.video_id}
      vodDurationS={result.vod.duration_s}
      candidates={candidates}
      // Straight to the picker: the request under test is the dialog's own.
      automatic={{ ...look, highlights: false }}
      onClose={() => undefined}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Make highlights video" }),
  );
  await vi.waitFor(() => expect(createHighlights).toHaveBeenCalledTimes(1));
  expect(createHighlights.mock.calls[0][0].caption_options).toEqual(
    look.caption_options,
  );
  const reply = (await createHighlights.mock.results[0].value) as {
    highlights: HighlightsVideo;
    created: boolean;
  };
  expect(reply.created).toBe(false);
  expect(reply.highlights.highlights_id).toBe(automatic.highlights_id);
});
