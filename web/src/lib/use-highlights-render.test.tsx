// @vitest-environment jsdom

// The highlights render hook when its holder is hidden and shown again (Next keeps a page it
// leaves mounted but hidden, and `next dev` runs StrictMode, which runs effects twice on show):
// the render it was following is picked up again, by its ID when it's known, else by asking for
// the same request, which the server answers with the same render (contract § 7.1).

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Activity, StrictMode, useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import {
  createMockClient,
  MOCK_RENDER_STEP_MS,
  resetMockStore,
} from "@/lib/api/mock";
import type { CreateHighlightsRequest } from "@/lib/api/types";
import {
  useHighlightsRender,
  type HighlightsRenderControl,
} from "@/lib/use-highlights-render";

const state = vi.hoisted(() => ({ client: null as ApiClient | null }));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POLL_INTERVAL_MS: 20,
  getApiClient: () => state.client,
}));

let now = Date.UTC(2026, 11, 6, 12, 0, 0);
let request: CreateHighlightsRequest;

beforeEach(async () => {
  window.localStorage.clear();
  resetMockStore();
  now = Date.UTC(2026, 11, 6, 12, 0, 0);
  state.client = createMockClient(() => now);
  const { job } = await state.client.createJob({
    vod: "9000000354",
    outputs: { clips: false, highlights: false },
  });
  now += 10 * 60_000;
  const result = await state.client.getResult(job.job_id);
  request = {
    job_id: job.job_id,
    segments: result.candidates.slice(0, 2).map((candidate) => ({
      candidate_id: candidate.candidate_id,
      start_s: candidate.start_s,
      end_s: candidate.end_s,
    })),
    order: "chronological",
    captions: false,
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Holds the hook and hands its latest control out, as the results page does. */
function Holder({
  onControl,
}: {
  onControl: (c: HighlightsRenderControl) => void;
}) {
  const control = useHighlightsRender();
  useEffect(() => onControl(control));
  return null;
}

function page(
  mode: "visible" | "hidden",
  onControl: (c: HighlightsRenderControl) => void,
) {
  return (
    <StrictMode>
      <Activity mode={mode}>
        <Holder onControl={onControl} />
      </Activity>
    </StrictMode>
  );
}

it("asks again for a render cut off before the server answered, and gets the same one back", async () => {
  const client = state.client!;
  let control: HighlightsRenderControl | null = null;
  const onControl = (c: HighlightsRenderControl) => {
    control = c;
  };
  const { rerender } = render(page("visible", onControl));
  await waitFor(() => expect(control).not.toBeNull());

  // The first answer is held back, so the page hides before it arrives.
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const createHighlights = vi.spyOn(client, "createHighlights");
  act(() => {
    control!.follow(async () => {
      const { highlights } = await client.createHighlights(request);
      await held;
      return highlights;
    }, request);
  });
  await waitFor(() => expect(createHighlights).toHaveBeenCalledTimes(1));
  const first = (await createHighlights.mock.results[0].value) as {
    highlights: { highlights_id: string };
  };

  await act(async () => {
    rerender(page("hidden", onControl));
  });
  await act(async () => {
    rerender(page("visible", onControl));
  });
  answer();

  // Followed on (not idle): the same request again, which hands back the same render.
  await waitFor(() =>
    expect(control!.render.phase).toMatch(/^(starting|following)$/),
  );
  await waitFor(() => expect(control!.render.phase).toBe("following"));
  expect(createHighlights.mock.calls.length).toBeGreaterThan(1);
  for (const [asked] of createHighlights.mock.calls) {
    expect(asked).toEqual(request);
  }
  const render_ = control!.render;
  expect(render_.phase === "following" && render_.video.highlights_id).toBe(
    first.highlights.highlights_id,
  );
  // Only one render exists for it on the server.
  const [summary] = await client.getJobStatuses([request.job_id]);
  expect(summary.highlights).toHaveLength(1);

  act(() => {
    now += 10 * 60_000;
  });
  await waitFor(
    () =>
      expect(
        control!.render.phase === "following" && control!.render.video.state,
      ).toBe("done"),
    { timeout: 3000 },
  );
}, 20_000);

it("follows a render it picked up by ID on after a hide and show, under StrictMode", async () => {
  const client = state.client!;
  const { highlights } = await client.createHighlights(request);
  act(() => {
    now += MOCK_RENDER_STEP_MS * 1.5;
  });
  let control: HighlightsRenderControl | null = null;
  const onControl = (c: HighlightsRenderControl) => {
    control = c;
  };
  const { rerender } = render(page("visible", onControl));
  await waitFor(() => expect(control).not.toBeNull());
  // The page picks it up by its ID, as it does a render the user started earlier.
  act(() => {
    control!.follow(
      () => client.getHighlights(highlights.highlights_id),
      null,
      highlights.highlights_id,
    );
  });
  await act(async () => {
    rerender(page("hidden", onControl));
  });
  await act(async () => {
    rerender(page("visible", onControl));
  });
  await waitFor(() => expect(control!.render.phase).toBe("following"));
  act(() => {
    now += 10 * 60_000;
  });
  await waitFor(
    () =>
      expect(
        control!.render.phase === "following" && control!.render.video.state,
      ).toBe("done"),
    { timeout: 3000 },
  );
}, 20_000);
