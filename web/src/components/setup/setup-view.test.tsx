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
import type { MouseEvent, ReactNode } from "react";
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

/** The summary's button (the mobile bar has the same one, hidden by CSS). */
const findMoments = () =>
  screen.getAllByRole("button", {
    name: /Find moments|Starting|Uploading/,
  })[0] as HTMLButtonElement;

function summaryValue(label: string): string {
  const summary = screen.getByRole("complementary", { name: "Summary" });
  const term = within(summary).getByText(label, { selector: "dt" });
  return term.nextElementSibling?.textContent ?? "";
}

describe("SetupView", () => {
  it("sends the range, layout, captions, clip length and outputs with the job", async () => {
    await renderSetup("vod=9000000001&profile=clips_highlights");
    await ready();
    expect(screen.getByText("user_001")).toBeTruthy();
    expect(summaryValue("Range")).toBe("0:00–6:00");
    expect(summaryValue("Highlights")).toBe("On");

    // Range: the start handle by keyboard, the end by typing.
    const start = screen.getByRole("slider", { name: "Range start" });
    fireEvent.keyDown(start, { key: "ArrowRight" });
    fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(start.getAttribute("aria-valuenow")).toBe("10");
    const endField = screen.getByLabelText("End time");
    fireEvent.change(endField, { target: { value: "5:00" } });
    fireEvent.keyDown(endField, { key: "Enter" });
    expect(
      screen
        .getByRole("slider", { name: "Range end" })
        .getAttribute("aria-valuenow"),
    ).toBe("300");

    // Layout from the picker popover.
    fireEvent.click(
      screen.getByRole("button", { name: "Layout: Split facecam" }),
    );
    const picker = screen.getByRole("dialog", { name: "Layout" });
    fireEvent.click(within(picker).getByRole("radio", { name: "Gameplay" }));
    expect(screen.queryByRole("dialog", { name: "Layout" })).toBeNull();

    // Clip length, caption style and outputs.
    fireEvent.click(screen.getByRole("button", { name: /Clip length/ }));
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Long (60–90s)" }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "Karaoke" }));
    fireEvent.click(screen.getByRole("switch", { name: "Highlights video" }));

    expect(summaryValue("Range")).toBe("0:10–5:00");
    expect(summaryValue("Length")).toBe("4m 50s");
    expect(summaryValue("Clips")).toBe("Top 10 · Long");
    expect(summaryValue("Layout")).toBe("Gameplay");
    expect(summaryValue("Captions")).toBe("Karaoke");
    expect(summaryValue("Highlights")).toBe("Off");
    expect(
      screen.getByRole("button", {
        name: /Preset: Clips \+ highlights \(edited\)/,
      }),
    ).toBeTruthy();

    fireEvent.click(findMoments());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    const target = new URL(state.push.mock.calls[0][0], "http://app");
    expect(target.pathname).toBe("/library");
    const jobId = target.searchParams.get("highlight") ?? "";
    const job = await state.client!.getJob(jobId);
    expect(job.options).toEqual({
      range_start_s: 10,
      range_end_s: 300,
      clip_length: "long",
      outputs: { clips: true, highlights: false },
      layout: "fit",
      caption_style: "karaoke",
      captions: true,
    });
  });

  it("opens the results when the same analysis is already done, and offers them up front", async () => {
    const { job } = await state.client!.createJob({ vod: "9000000001" });
    now += 10 * 60_000;
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    expect(
      screen.getByRole("link", { name: "Open results" }).getAttribute("href"),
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

  it("switching the preset resets the outputs to it", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    fireEvent.click(screen.getByRole("radio", { name: "Bold" }));
    expect(screen.getByRole("button", { name: /\(edited\)/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Preset: Clips/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Highlights" }));
    expect(
      screen.getByRole("button", { name: "Preset: Highlights" }),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("switch", { name: "Clips" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      screen
        .getByRole("switch", { name: "Highlights video" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen
        .getByRole("radio", { name: "Classic" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("needs at least one output", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    fireEvent.click(screen.getByRole("switch", { name: "Clips" }));
    expect(findMoments().disabled).toBe(true);
    expect(
      screen.getAllByText("Turn on clips or the highlights video."),
    ).toHaveLength(2);
    // The phone bar says it too, next to its button.
    expect(screen.getByTestId("mobile-submit-message").textContent).toBe(
      "Turn on clips or the highlights video.",
    );
    // The layout only applies to clips.
    expect(
      (screen.getByRole("button", { name: /^Layout:/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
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
    const captions = screen.getByRole("switch", {
      name: "Captions",
    }) as HTMLButtonElement;
    expect(captions.disabled).toBe(true);
    expect(captions.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.getByRole("button", { name: "Why captions are off" }),
    ).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Karaoke" })).toBeNull();
    expect(summaryValue("Captions")).toBe("Off");
    // Only the layouts the server lists are offered.
    fireEvent.click(
      screen.getByRole("button", { name: "Layout: Split facecam" }),
    );
    const picker = screen.getByRole("dialog", { name: "Layout" });
    expect(
      within(picker)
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
    // The top bar has the page's one h1; the failure is a section under it.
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

  it("opens the preset menu at least as wide as its button", async () => {
    await renderSetup("vod=9000000001&profile=clips");
    await ready();
    const button = screen.getByRole("button", { name: /^Preset:/ });
    vi.spyOn(button, "offsetWidth", "get").mockReturnValue(240);
    fireEvent.click(button);
    const menu = screen.getByRole("menu", { name: "Preset" });
    expect(menu.style.minWidth).toBe("240px");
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

  it("shows a submit error in the summary and in the phone bar", async () => {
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

    const startField = screen.getByLabelText("Start time") as HTMLInputElement;
    fireEvent.change(startField, { target: { value: "later" } });
    fireEvent.keyDown(startField, { key: "Enter" });
    expect(startField.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(startField);
    expect(startField.value).toBe("0:00:00");
  });
});
