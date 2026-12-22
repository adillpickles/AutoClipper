// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Activity, type MouseEvent, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import {
  SERVER_UNREACHABLE_MESSAGE,
  TWITCH_CREDENTIALS_MESSAGE,
} from "@/lib/api/errors";
import { createMockClient, resetMockStore } from "@/lib/api/mock";
import { resetUploadStore, startUpload } from "@/lib/upload-store";
import { clearVodLookups } from "@/lib/vod-lookup";

import { SetupView } from "./setup-view";

const state = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  params: new URLSearchParams(),
  pathname: "/new",
  client: null as ApiClient | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push, replace: state.replace }),
  useSearchParams: () => state.params,
  usePathname: () => state.pathname,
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

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => state.client };
});

let now = Date.UTC(2026, 10, 28, 12, 0, 0);

beforeEach(() => {
  resetMockStore();
  resetUploadStore();
  clearVodLookups();
  now = Date.UTC(2026, 10, 28, 12, 0, 0);
  state.pathname = "/new";
  state.client = createMockClient(() => now, 1);
});

afterEach(() => {
  cleanup();
  state.push.mockReset();
  state.replace.mockReset();
});

async function renderSetup(query: string) {
  state.params = new URLSearchParams(query);
  return render(<SetupView />);
}

async function ready() {
  return screen.findByRole("heading", { level: 1, name: "Synthetic stream 1" });
}

/** The page's button (the phone bar has the same one, hidden by CSS). */
const findMoments = () =>
  screen.getAllByRole("button", {
    name: /Find moments|Starting|Uploading/,
  })[0] as HTMLButtonElement;

/** Open the folded Customise section. */
function openCustomise() {
  const toggle = screen.getByRole("button", { name: /^Customise/ });
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  return screen.getByRole("region", { name: "Customise" });
}

describe("SetupView", () => {
  it("shows the VOD once: a big cover, the title beside it, the length in one place", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    expect(
      screen.getByRole("link", { name: "user_001" }).getAttribute("href"),
    ).toBe("/channels?channel=user_001");
    // 6 minutes, said once; the range reads "Whole stream", not the length again.
    expect(screen.getAllByText(/^6m$/)).toHaveLength(1);
    expect(screen.getByText("Whole stream")).toBeTruthy();
    // (The end handle's time only floats over it on hover, focus or a drag.)
    expect(
      screen.queryByText("0:06:00", { ignore: '[aria-hidden="true"]' }),
    ).toBeNull();
    // No summary panel, and no output switches outside Customise.
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Clips" })).toBeNull();
    // Customise starts folded, with what it holds in one line.
    expect(
      screen
        .getByRole("button", { name: /^Customise/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.getByTestId("customise-summary").textContent).toBe(
      "5 clips, 20–45s, Split facecam, Classic captions",
    );
  });

  it("sends the range, layout, captions, clip length and outputs, then opens the job's page", async () => {
    await renderSetup("vod=9000000001&profile=clips_highlights");
    await ready();

    // Range: the start handle by keyboard, the end by typing after Enter.
    const start = screen.getByRole("slider", { name: "Range start" });
    fireEvent.keyDown(start, { key: "ArrowRight" });
    fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(start.getAttribute("aria-valuenow")).toBe("10");
    const end = screen.getByRole("slider", { name: "Range end" });
    end.focus();
    fireEvent.keyDown(end, { key: "Enter" });
    const endField = screen.getByLabelText("End time") as HTMLInputElement;
    expect(document.activeElement).toBe(endField);
    expect(endField.value).toBe("0:06:00");
    fireEvent.change(endField, { target: { value: "5:00" } });
    fireEvent.keyDown(endField, { key: "Enter" });
    expect(end.getAttribute("aria-valuenow")).toBe("300");
    expect(endField.value).toBe("0:05:00");
    expect(
      (screen.getByLabelText("Start time") as HTMLInputElement).value,
    ).toBe("0:00:10");
    expect(screen.getByTestId("range-readout").textContent).toBe(
      "Length 4m 50s",
    );

    // The options, from Customise.
    const customise = openCustomise();
    fireEvent.click(within(customise).getByRole("radio", { name: "Clips" }));
    fireEvent.click(within(customise).getByRole("radio", { name: "60–90s" }));
    // "Gameplay" until the Settings lane renames it "Full frame" (#319).
    fireEvent.click(
      within(customise).getByRole("radio", { name: /^(Gameplay|Full frame)$/ }),
    );
    fireEvent.click(within(customise).getByRole("radio", { name: "Karaoke" }));
    // Caption colours and placement for this VOD.
    const colours = within(customise).getByRole("group", {
      name: "Caption colours and placement",
    });
    fireEvent.click(
      within(
        within(colours).getByRole("radiogroup", { name: "Text" }),
      ).getByRole("radio", { name: "Pink" }),
    );
    fireEvent.click(within(colours).getByRole("radio", { name: "Top" }));
    expect(screen.getByTestId("customise-summary").textContent).toMatch(
      /^5 clips, 60–90s, (Gameplay|Full frame), Karaoke captions$/,
    );

    fireEvent.click(findMoments());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    const target = state.push.mock.calls[0][0] as string;
    const jobId = /^\/jobs\/([^/]+)\/results$/.exec(target)?.[1] ?? "";
    const job = await state.client!.getJob(jobId);
    expect(job.options).toEqual({
      range_start_s: 10,
      range_end_s: 300,
      clip_length: "long",
      clip_count: null,
      outputs: { clips: true, highlights: false },
      layout: "fit",
      caption_style: "karaoke",
      caption_options: {
        text_color: "#F472B6",
        stroke_color: null,
        highlight_color: null,
        placement: "top",
        placement_y: null,
      },
      captions: true,
    });
  });

  it("shows the automatic clip count and lets the user choose one", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const customise = openCustomise();
    const input = within(customise).getByRole("spinbutton", {
      name: "Number of clips",
    }) as HTMLInputElement;
    const auto = within(customise).getByRole("button", { name: "Auto" });
    expect(input.value).toBe("5");
    expect(auto.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(
      within(customise).getByRole("button", { name: "More clips" }),
    );
    expect(input.value).toBe("6");
    expect(auto.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "6 clips",
    );

    fireEvent.click(auto);
    expect(input.value).toBe("5");
    expect(auto.getAttribute("aria-pressed")).toBe("true");

    fireEvent.change(input, { target: { value: "12" } });
    expect(input.value).toBe("12");
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "12 clips",
    );
    fireEvent.click(findMoments());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    const target = state.push.mock.calls[0][0] as string;
    const jobId = /^\/jobs\/([^/]+)\/results$/.exec(target)?.[1] ?? "";
    const job = await state.client!.getJob(jobId);
    expect(job.options?.clip_count).toBe(12);
  });

  it("opens the results when the same analysis is already done, and offers them up front", async () => {
    const { job } = await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const before = screen.getByTestId("analyzed-before");
    expect(before.textContent).toContain("Analyzed before");
    expect(
      within(before)
        .getByRole("link", { name: "Open previous results" })
        .getAttribute("href"),
    ).toBe(`/jobs/${job.job_id}/results`);
    // The earlier analysis's chat activity is drawn on the range strip.
    await screen.findByTestId("range-activity");

    fireEvent.click(findMoments());
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith(
        `/jobs/${job.job_id}/results?reused=1`,
      ),
    );
  });

  it("starts from the clip count an earlier analysis has, which finding moments keeps", async () => {
    const { job } = await state.client!.createJob({
      vod: "9000000001",
      clip_count: 2,
    });
    now += 10 * 60_000;
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const customise = openCustomise();
    expect(
      (
        within(customise).getByRole("spinbutton", {
          name: "Number of clips",
        }) as HTMLInputElement
      ).value,
    ).toBe("2");
    expect(
      within(customise)
        .getByRole("button", { name: "Auto" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "2 clips",
    );

    fireEvent.click(findMoments());
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith(
        `/jobs/${job.job_id}/results?reused=1`,
      ),
    );
    const reused = await state.client!.getJob(job.job_id);
    expect(reused.options?.clip_count).toBe(2);
  });

  it("re-analyzes a VOD analyzed before with what the page shows", async () => {
    const { job } = await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    const createJob = vi.spyOn(state.client!, "createJob");
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Range start" }), {
      key: "PageUp",
    });
    fireEvent.click(screen.getByRole("button", { name: "Re-analyze" }));
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    expect(createJob.mock.calls[0][0]).toMatchObject({
      vod: "9000000001",
      reanalyze: true,
      range_start_s: 60,
    });
    const target = state.push.mock.calls[0][0] as string;
    expect(target).toMatch(/^\/jobs\/[^/]+\/results$/);
    expect(target).not.toContain(job.job_id);
  });

  it("doesn't keep an earlier VOD's chat activity for a VOD without an analysis", async () => {
    await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    const view = await renderSetup("vod=9000000001&profile=clips");
    await ready();
    await screen.findByTestId("range-activity");

    // Next keeps the page mounted, so the same SetupView gets the next VOD (#304).
    state.params = new URLSearchParams("vod=9000000003&profile=clips");
    view.rerender(<SetupView />);
    await screen.findByRole("heading", {
      level: 1,
      name: "Synthetic stream 3",
    });
    expect(screen.queryByTestId("range-activity")).toBeNull();
    expect(screen.queryByTestId("analyzed-before")).toBeNull();
  });

  it("draws how loud a video without chat was, and says so", async () => {
    await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    const real = state.client!.getResult.bind(state.client);
    state.client!.getResult = async (jobId: string) => ({
      ...(await real(jobId)),
      activity: {
        step_s: 10,
        chat: null,
        loudness: Array.from({ length: 36 }, (_, i) => -40 + (i % 5) * 4),
      },
    });
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const drawn = await screen.findByTestId("range-activity");
    expect(drawn.querySelector("path")?.getAttribute("class")).toContain(
      "stroke-loudness",
    );
    fireEvent.click(screen.getByRole("button", { name: "About the range" }));
    expect(document.body.textContent).toContain("how loud it was");
    expect(document.body.textContent).not.toContain("The amber area");
  });

  it("shows pictures of the video on the range strip, and a plain strip without them", async () => {
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiMode: "http",
      apiOrigin: "http://127.0.0.1:8000",
    };
    state.client!.resolveUrl = (url) => `http://127.0.0.1:8000${url}`;
    try {
      await renderSetup("vod=9000000001&profile=clips");
      await ready();
      const frames = screen.getByTestId("range-frames");
      expect(frames.getAttribute("src")).toBe(
        "http://127.0.0.1:8000/api/v1/vods/9000000001/frames?count=8",
      );
      expect(frames.className).toContain("opacity-0");
      fireEvent.load(frames);
      expect(frames.className).toContain("opacity-100");
      // A video without any answers 204, which an image reports as an error.
      fireEvent.error(frames);
      expect(screen.queryByTestId("range-frames")).toBeNull();
      expect(screen.getByTestId("range-strip")).toBeTruthy();
    } finally {
      delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
    }
  });

  it("asks for no pictures without a server", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    expect(screen.queryByTestId("range-frames")).toBeNull();
  });

  it("shows the layout and clip length only for clips, and colors the page by what it makes", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const customise = openCustomise();
    const main = screen.getByRole("main");
    expect(main.getAttribute("style")).toContain("--option-clips");
    expect(
      within(customise).getByRole("radiogroup", { name: "Layout" }),
    ).toBeTruthy();
    fireEvent.click(
      within(customise).getByRole("radio", { name: "Highlights" }),
    );
    expect(
      within(customise).queryByRole("radiogroup", { name: "Layout" }),
    ).toBeNull();
    expect(
      within(customise).queryByRole("radiogroup", { name: "Clip length" }),
    ).toBeNull();
    expect(screen.getByTestId("customise-summary").textContent).toBe(
      "Classic captions",
    );
    expect(main.getAttribute("style")).toContain("--option-highlights");
    expect(findMoments().disabled).toBe(false);
  });

  it("turns captions off and offers only the server's layouts", async () => {
    state.client!.getHealth = async () => ({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: false,
      caption_styles: ["classic"],
      layouts: ["center_crop", "stacked"],
    });
    await renderSetup("vod=9000000001");
    await ready();
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "No captions",
    );
    const customise = openCustomise();
    const captions = within(customise).getByRole("switch", {
      name: "Captions",
    }) as HTMLButtonElement;
    expect(captions.disabled).toBe(true);
    expect(captions.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByRole("button", { name: "Why captions are off" }),
    ).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Karaoke" })).toBeNull();
    // Only the layouts the server lists are offered.
    expect(
      within(within(customise).getByRole("radiogroup", { name: "Layout" }))
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-label")),
    ).toEqual(["Split facecam", "Fill"]);
  });

  it("explains missing Twitch credentials with a link to the setup docs", async () => {
    await renderSetup("vod=9000000090");
    expect(
      await screen.findByRole("heading", {
        name: "Twitch credentials are missing",
      }),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: /How to set them up/ })
        .getAttribute("href"),
    ).toContain("setup.md#twitch-credentials");
    expect(
      screen.getByRole("link", { name: "Go back" }).getAttribute("href"),
    ).toBe("/");
    // Plain words; the setting names sit behind the (i).
    expect(screen.getByText(TWITCH_CREDENTIALS_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(/TWITCH_CLIENT_ID/)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Which settings are missing" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Which settings are missing" })
        .textContent,
    ).toMatch(/TWITCH_CLIENT_ID/);
    // The page keeps one h1 (for screen readers); the failure is a section under it.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("says the server can't be reached when the lookup gets no answer", async () => {
    state.client!.lookupVod = async () => {
      throw new TypeError("Failed to fetch");
    };
    await renderSetup("vod=9000000001");
    expect(
      await screen.findByRole("heading", { name: "Couldn't look up the VOD" }),
    ).toBeTruthy();
    expect(screen.getByText(SERVER_UNREACHABLE_MESSAGE)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("keeps its own VOD while it's kept hidden behind another page", async () => {
    const { rerender } = await renderSetup("vod=9000000001&profile=clips");
    await ready();
    // Next keeps the page mounted, hidden, and the URL hooks follow the next page.
    state.pathname = "/library";
    state.params = new URLSearchParams("highlight=job_1");
    rerender(<SetupView />);
    await act(async () => {});
    expect(screen.queryByText("This VOD can't be analyzed")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "Synthetic stream 1" }),
    ).toBeTruthy();
  });

  it("holds the skip link's target only while it shows", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    expect(document.querySelectorAll("#main-content")).toHaveLength(1);
  });

  it("retries a failed lookup", async () => {
    const real = state.client!.lookupVod.bind(state.client);
    let calls = 0;
    state.client!.lookupVod = (vod: string) => {
      calls += 1;
      return calls === 1 ? real("9000000091") : real(vod);
    };
    await renderSetup("vod=9000000001");
    expect(
      await screen.findByRole("heading", { name: "Couldn't look up the VOD" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await ready();
  });

  it("says when the VOD itself can't be analyzed", async () => {
    await renderSetup("vod=9000000004");
    expect(
      await screen.findByRole("heading", {
        name: "This VOD can't be analyzed",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    cleanup();
    await renderSetup("vod=nonsense");
    expect(
      await screen.findByRole("heading", {
        name: "This VOD can't be analyzed",
      }),
    ).toBeTruthy();
  });

  it("waits for an upload that is still running, then sends it", async () => {
    const createJob = vi.spyOn(state.client!, "createJob");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = state.client!.uploadVideo.bind(state.client);
    state.client!.uploadVideo = async (file, options) => {
      options?.onProgress?.({ loaded: 6, total: 12, fraction: 0.5 });
      await gate;
      return real(file, options);
    };
    const key = startUpload(new File(["0123456789ab"], "vod.mp4"));
    await renderSetup(`vod=9000000001&profile=clips&upload=${key}`);
    await ready();
    expect(screen.getByTestId("attached-file").textContent).toContain(
      "Using your file:",
    );

    fireEvent.click(findMoments());
    await waitFor(() =>
      expect(findMoments().textContent).toContain("Uploading 50%"),
    );
    expect(createJob).not.toHaveBeenCalled();
    await act(async () => release());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    expect(createJob.mock.calls[0][0].upload_id).toMatch(/^upl_/);
  });

  it("says when an upload was lost to a reload and lets it go", async () => {
    await renderSetup("vod=9000000001&profile=clips&upload=local_gone");
    await ready();
    expect(
      screen.getByText(/upload stopped when the page reloaded/),
    ).toBeTruthy();
    expect(findMoments().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
    expect(state.replace).toHaveBeenCalledWith(
      "/new?vod=9000000001&profile=clips",
      {
        scroll: false,
      },
    );
  });

  it("shows a submit error under the button and in the phone bar", async () => {
    state.client!.createJob = async () => {
      throw new TypeError("offline");
    };
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    fireEvent.click(findMoments());
    expect((await screen.findByRole("alert")).textContent).toBe(
      SERVER_UNREACHABLE_MESSAGE,
    );
    expect(screen.getByTestId("mobile-submit-message").textContent).toBe(
      SERVER_UNREACHABLE_MESSAGE,
    );
    expect(findMoments().disabled).toBe(false);
  });

  it("gives each range handle the bounds the other one leaves it", async () => {
    await renderSetup("vod=9000000001");
    await ready();
    const start = screen.getByRole("slider", { name: "Range start" });
    const end = screen.getByRole("slider", { name: "Range end" });
    expect(start.getAttribute("aria-valuemin")).toBe("0");
    expect(start.getAttribute("aria-valuemax")).toBe("300");
    expect(end.getAttribute("aria-valuemin")).toBe("60");
    expect(end.getAttribute("aria-valuemax")).toBe("360");
    fireEvent.keyDown(end, { key: "Home" });
    expect(end.getAttribute("aria-valuenow")).toBe("60");
    expect(start.getAttribute("aria-valuemax")).toBe("0");
    // A visible focus ring: Tailwind 4's `outline-none` would hide the focus-visible outline.
    expect(start.className).not.toMatch(/(^|\s)outline-none(\s|$)/);
    expect(start.className).toContain("focus-visible:outline-2");
  });

  it("drags the range handles and ignores times that aren't times", async () => {
    await renderSetup("vod=9000000001");
    await ready();
    const strip = screen.getByTestId("range-strip");
    strip.getBoundingClientRect = () =>
      ({
        left: 0,
        width: 360,
        top: 0,
        height: 44,
        right: 360,
        bottom: 44,
      }) as DOMRect;
    strip.setPointerCapture = () => {};
    strip.hasPointerCapture = () => true;
    strip.releasePointerCapture = () => {};
    const end = screen.getByRole("slider", { name: "Range end" });
    // Grabbed 6 s left of its value: the handle keeps that offset instead of jumping.
    fireEvent.pointerDown(end, { button: 0, clientX: 354, pointerId: 1 });
    expect(end.getAttribute("aria-valuenow")).toBe("360");
    fireEvent.pointerMove(strip, { clientX: 200, pointerId: 1 });
    fireEvent.pointerUp(strip, { pointerId: 1 });
    expect(end.getAttribute("aria-valuenow")).toBe("206");

    // Double-click a handle to type its time; nonsense is refused, Escape keeps the old one.
    fireEvent.pointerDown(end, { button: 0, clientX: 206, pointerId: 2 });
    fireEvent.pointerUp(strip, { pointerId: 2 });
    fireEvent.doubleClick(strip);
    const endField = screen.getByLabelText("End time") as HTMLInputElement;
    expect(document.activeElement).toBe(endField);
    expect(endField.value).toBe("0:03:26");
    fireEvent.change(endField, { target: { value: "later" } });
    fireEvent.keyDown(endField, { key: "Enter" });
    expect(endField.getAttribute("aria-invalid")).toBe("true");
    fireEvent.keyDown(endField, { key: "Escape" });
    expect(endField.getAttribute("aria-invalid")).toBeNull();
    expect(endField.value).toBe("0:03:26");
    expect(end.getAttribute("aria-valuenow")).toBe("206");
    // Leaving the field with nonsense in it drops it too.
    fireEvent.change(endField, { target: { value: "soon" } });
    fireEvent.blur(endField);
    expect(endField.value).toBe("0:03:26");
    expect(end.getAttribute("aria-valuenow")).toBe("206");
  });

  it("takes typed start and end times in step with the handles, clamped to the VOD", async () => {
    await renderSetup("vod=9000000001");
    await ready();
    const start = screen.getByRole("slider", { name: "Range start" });
    const end = screen.getByRole("slider", { name: "Range end" });
    const startField = screen.getByLabelText("Start time") as HTMLInputElement;
    const endField = screen.getByLabelText("End time") as HTMLInputElement;
    expect(startField.value).toBe("0:00:00");
    expect(endField.value).toBe("0:06:00");
    expect(screen.getByTestId("range-readout").textContent).toBe(
      "Whole stream",
    );
    // The text keyboard on a phone (a numeric keypad has no ":"), with Enter as "done".
    for (const field of [startField, endField]) {
      expect(field.getAttribute("inputmode")).not.toBe("numeric");
      expect(field.getAttribute("inputmode")).not.toBe("decimal");
      expect(field.getAttribute("enterkeyhint")).toBe("done");
    }

    // A dot or a space as the separator, for a keyboard that leans numeric.
    fireEvent.change(startField, { target: { value: "0.02.00" } });
    fireEvent.keyDown(startField, { key: "Enter" });
    expect(start.getAttribute("aria-valuenow")).toBe("120");
    fireEvent.change(startField, { target: { value: "0 01 45" } });
    fireEvent.keyDown(startField, { key: "Enter" });
    expect(start.getAttribute("aria-valuenow")).toBe("105");

    // mm:ss, applied on leaving the field.
    fireEvent.change(startField, { target: { value: "1:30" } });
    fireEvent.blur(startField);
    expect(start.getAttribute("aria-valuenow")).toBe("90");
    expect(startField.value).toBe("0:01:30");
    // Plain seconds.
    fireEvent.change(endField, { target: { value: "200" } });
    fireEvent.keyDown(endField, { key: "Enter" });
    expect(end.getAttribute("aria-valuenow")).toBe("200");
    // h:mm:ss past the VOD's end stops at its end.
    fireEvent.change(endField, { target: { value: "2:30:00" } });
    fireEvent.keyDown(endField, { key: "Enter" });
    expect(end.getAttribute("aria-valuenow")).toBe("360");
    expect(endField.value).toBe("0:06:00");
    // A start past the end keeps the minute before the end.
    fireEvent.change(startField, { target: { value: "0:05:59" } });
    fireEvent.keyDown(startField, { key: "Enter" });
    expect(start.getAttribute("aria-valuenow")).toBe("300");
    expect(startField.value).toBe("0:05:00");

    // The handle's keys move the field, and the field's arrows move the handle.
    fireEvent.keyDown(start, { key: "Home" });
    expect(startField.value).toBe("0:00:00");
    fireEvent.keyDown(startField, { key: "ArrowUp" });
    expect(start.getAttribute("aria-valuenow")).toBe("5");
    fireEvent.keyDown(startField, { key: "ArrowUp", shiftKey: true });
    expect(startField.value).toBe("0:01:05");
    fireEvent.keyDown(startField, { key: "ArrowDown" });
    expect(start.getAttribute("aria-valuenow")).toBe("60");
  });

  it("disables the time fields for a VOD too short to pick a part of", async () => {
    state.client!.lookupVod = async (vod: string) => ({
      ...(await createMockClient(() => now, 1).lookupVod(vod)),
      duration_s: 45,
    });
    await renderSetup("vod=9000000001");
    await ready();
    expect(
      (screen.getByLabelText("Start time") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByLabelText("End time") as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it("keeps the range and Customise when the kept page is shown again", async () => {
    state.params = new URLSearchParams("vod=9000000001&profile=clips");
    const view = render(
      <Activity mode="visible">
        <SetupView />
      </Activity>,
    );
    await ready();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Range end" }), {
      key: "Home",
    });
    const customise = openCustomise();
    fireEvent.click(within(customise).getByRole("radio", { name: "60–90s" }));
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "60–90s",
    );

    // Next hides the page behind the job's page, then shows it again on Back (#184).
    state.pathname = "/jobs/job_1/results";
    state.params = new URLSearchParams();
    view.rerender(
      <Activity mode="hidden">
        <SetupView />
      </Activity>,
    );
    await act(async () => {});
    state.pathname = "/new";
    state.params = new URLSearchParams("vod=9000000001&profile=clips");
    view.rerender(
      <Activity mode="visible">
        <SetupView />
      </Activity>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(
      screen
        .getByRole("slider", { name: "Range end" })
        .getAttribute("aria-valuenow"),
    ).toBe("60");
    expect(screen.getByTestId("customise-summary").textContent).toContain(
      "60–90s",
    );
  });

  it("draws the stretches with no chat data on the range strip", async () => {
    const { job } = await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    const real = state.client!.getResult.bind(state.client);
    state.client!.getResult = async (jobId: string) => {
      const result = await real(jobId);
      const step = 10;
      const chat = Array.from({ length: 36 }, (_, i) =>
        i >= 6 && i < 12 ? null : 1 + (i % 4),
      );
      return {
        ...result,
        activity: { step_s: step, chat, loudness: null },
      };
    };
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    expect(job.job_id).toBeTruthy();
    const gap = await screen.findByTestId("chat-gap");
    expect(
      within(screen.getByTestId("range-strip")).getByTestId("chat-gap"),
    ).toBe(gap);
    expect(gap.getAttribute("data-start-s")).toBe("60");
    expect(gap.getAttribute("data-end-s")).toBe("120");
  });

  it("floats a handle's time over it while it's dragged", async () => {
    await renderSetup("vod=9000000001");
    await ready();
    const strip = screen.getByTestId("range-strip");
    strip.getBoundingClientRect = () =>
      ({
        left: 0,
        width: 360,
        top: 0,
        height: 44,
        right: 360,
        bottom: 44,
      }) as DOMRect;
    strip.setPointerCapture = () => {};
    strip.hasPointerCapture = () => true;
    strip.releasePointerCapture = () => {};
    const start = screen.getByRole("slider", { name: "Range start" });
    const bubble = within(start).getByText("0:00:00");
    expect(bubble.className).toContain("opacity-0");
    fireEvent.pointerDown(start, { button: 0, clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(strip, { clientX: 90, pointerId: 1 });
    expect(within(start).getByText("0:01:30").className).toContain(
      "opacity-100",
    );
    fireEvent.pointerUp(strip, { pointerId: 1 });
    expect(within(start).getByText("0:01:30").className).toContain("opacity-0");
  });

  it("shows the inline sample message and Library link on unsupported VODs in sample mode", async () => {
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = { apiMode: "sample" };
    const lookupSpy = vi.spyOn(state.client!, "lookupVod");
    try {
      await renderSetup("vod=123456789");
      expect(
        await screen.findByRole("heading", {
          name: /analyze your own streams in the app/i,
        }),
      ).toBeTruthy();
      expect(screen.queryByText(/couldn't look up the vod/i)).toBeNull();
      expect(
        screen
          .getByRole("link", { name: /open the library/i })
          .getAttribute("href"),
      ).toBe("/library");
      expect(
        screen.getByRole("link", { name: /download autoclipper/i }),
      ).toBeTruthy();
      expect(lookupSpy).not.toHaveBeenCalled();
    } finally {
      delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
    }
  });
});
