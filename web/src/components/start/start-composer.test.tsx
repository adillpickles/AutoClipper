// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Activity, type MouseEvent, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiClient } from "@/lib/api/client";
import { createMockClient, resetMockStore } from "@/lib/api/mock";
import type { VodInfo } from "@/lib/api/types";
import { requestLinkFocus, takeLinkFocus } from "@/lib/link-focus";
import { noteAnalysisStarted } from "@/lib/start-session";
import { removeUpload, resetUploadStore } from "@/lib/upload-store";
import { clearVodLookups } from "@/lib/vod-lookup";

import { StartComposer } from "./start-composer";

const state = vi.hoisted(() => ({
  push: vi.fn(),
  client: null as ApiClient | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push }),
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

beforeEach(() => {
  resetMockStore();
  resetUploadStore();
  clearVodLookups();
  state.client = createMockClient(Date.now, 1);
});

afterEach(() => {
  cleanup();
  state.push.mockReset();
});

const linkInput = () => screen.getByLabelText("Stream, video or channel link");
const continueButton = () =>
  screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
const flush = () => act(async () => undefined);

function typeLink(value: string) {
  fireEvent.change(linkInput(), { target: { value } });
}

function video(name = "vod.mp4", content = "0123456789ab") {
  return new File([content], name, { type: "video/mp4" });
}

async function renderReady() {
  render(<StartComposer />);
  await screen.findByRole("radio", { name: /Clips \+ highlights/ });
}

describe("StartComposer", () => {
  it("focuses the link box when New asked for it, on opening or while showing", async () => {
    requestLinkFocus();
    await renderReady();
    expect(document.activeElement).toBe(linkInput());

    // Already on the start page: New focuses it again.
    linkInput().blur();
    expect(document.activeElement).not.toBe(linkInput());
    act(() => requestLinkFocus());
    expect(document.activeElement).toBe(linkInput());
    // Taken: opening the page again without New leaves focus alone.
    expect(takeLinkFocus()).toBe(false);
  });

  it("keeps Continue off until there's a link and explains a wrong one in one line", async () => {
    await renderReady();
    expect(continueButton().disabled).toBe(true);

    typeLink("not a link");
    expect(continueButton().disabled).toBe(false);
    fireEvent.click(continueButton());
    expect(screen.getByRole("alert").textContent).toMatch(
      /VOD link .* or a channel/,
    );
    expect(linkInput().getAttribute("aria-invalid")).toBe("true");

    // A clip link gets the specific message.
    typeLink("https://clips.twitch.tv/SomeClip");
    fireEvent.click(continueButton());
    expect(screen.getByRole("alert").textContent).toMatch(/clip link/);
    expect(state.push).not.toHaveBeenCalled();
  });

  it("tracks a channel from a channel link or login", async () => {
    await renderReady();
    typeLink("https://www.twitch.tv/user_001");
    // The box says what Enter will do, and the button is named for it.
    expect(
      screen.getByText(/Tracks user_001 on the Channels page/),
    ).toBeTruthy();
    const track = screen.getByRole("button", { name: "Track channel" });
    expect(track.getAttribute("aria-describedby")).toBeNull();
    expect(linkInput().getAttribute("aria-describedby")).toBeTruthy();
    // A file attached meanwhile has nothing to go with once the channel is tracked.
    fireEvent.change(screen.getByLabelText("Choose a VOD video file"), {
      target: { files: [video()] },
    });
    expect(screen.getByTestId("attached-file")).toBeTruthy();
    fireEvent.click(track);
    expect(state.push).toHaveBeenCalledWith(
      "/channels?channel=user_001&track=1",
    );
    // Back here later, the form starts clean.
    expect((linkInput() as HTMLInputElement).value).toBe("");
    expect(screen.queryByTestId("attached-file")).toBeNull();
    expect(screen.queryByRole("button", { name: "Track channel" })).toBeNull();

    typeLink("youtube.com/@User_002");
    expect(
      screen.getByText(/Tracks @user_002 on the Channels page/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Track channel" }));
    expect(state.push).toHaveBeenLastCalledWith(
      "/channels?channel=%40user_002&track=1",
    );
  });

  it("has both placeholders in the first render, picked by CSS", async () => {
    await renderReady();
    // The phone's shorter one is hidden by CSS above 640px; the long one hidden below.
    expect(linkInput().getAttribute("placeholder")).toBe(
      "Paste a stream, video or channel link",
    );
    expect(linkInput().className).toContain(
      "max-sm:placeholder:text-transparent",
    );
    const short = screen.getByTestId("vod-placeholder-short");
    expect(short.textContent).toBe("Stream, video or channel link");
    expect(short.getAttribute("aria-hidden")).toBe("true");
    expect(short.className).toContain("max-sm:peer-placeholder-shown:flex");
  });

  it("colors the page in the chosen option's tone", async () => {
    await renderReady();
    const backdrop = screen.getByTestId("start-backdrop");
    expect(backdrop.getAttribute("data-tone")).toBe("clips");
    fireEvent.click(screen.getByRole("radio", { name: "Clips + highlights" }));
    expect(backdrop.getAttribute("data-tone")).toBe("both");
    fireEvent.click(screen.getByRole("radio", { name: "Highlights" }));
    expect(backdrop.getAttribute("data-tone")).toBe("highlights");
    // Each option carries its own color, so they read apart before one is picked.
    expect(
      screen.getByRole("radio", { name: "Clips" }).getAttribute("data-tone"),
    ).toBe("clips");
    // Arrows move the choice too (one Tab stop).
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "Preset" }), {
      key: "ArrowLeft",
    });
    expect(backdrop.getAttribute("data-tone")).toBe("both");
  });

  it("looks the VOD up, then opens the setup page with the chosen preset", async () => {
    await renderReady();
    // The default preset is selected first.
    expect(
      screen.getByRole("radio", { name: "Clips" }).getAttribute("aria-checked"),
    ).toBe("true");
    const highlights = screen.getByRole("radio", { name: "Highlights" });
    fireEvent.click(highlights);
    expect(highlights.getAttribute("aria-checked")).toBe("true");

    let finish: (info: VodInfo) => void = () => {};
    const real = state.client!.lookupVod.bind(state.client);
    state.client!.lookupVod = vi.fn(
      (vod: string) =>
        new Promise<VodInfo>((resolve) => {
          finish = resolve;
          void real(vod);
        }),
    );

    typeLink("https://www.twitch.tv/videos/9000000001?t=1h");
    fireEvent.click(continueButton());
    await waitFor(() =>
      expect(continueButton().getAttribute("aria-busy")).toBe("true"),
    );
    expect(continueButton().disabled).toBe(true);

    finish(await real("9000000001"));
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith(
        "/new?vod=9000000001&profile=highlights",
      ),
    );
  });

  it("stays here when Twitch doesn't have the VOD", async () => {
    await renderReady();
    typeLink("9000000004");
    fireEvent.click(continueButton());
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /isn't available on Twitch/,
    );
    expect(state.push).not.toHaveBeenCalled();
    expect(continueButton().disabled).toBe(false);

    // A VOD whose stream is still live can't be analyzed yet either.
    typeLink("9000000093");
    fireEvent.click(continueButton());
    await waitFor(() =>
      expect(linkInput().getAttribute("aria-invalid")).toBe("true"),
    );
    expect(state.push).not.toHaveBeenCalled();
  });

  it("goes on to the setup page when the lookup fails for another reason", async () => {
    await renderReady();
    typeLink("9000000090");
    fireEvent.click(continueButton());
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith(
        "/new?vod=9000000090&profile=clips",
      ),
    );
  });

  it("attaches a file from the + menu, uploads it at once and passes it on", async () => {
    await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Add a video file" }));
    const picker = screen.getByLabelText(
      "Choose a VOD video file",
    ) as HTMLInputElement;
    const pick = vi.spyOn(picker, "click");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Upload video file…" }),
    );
    expect(pick).toHaveBeenCalled();

    fireEvent.change(picker, { target: { files: [video()] } });
    const chip = screen.getByTestId("attached-file");
    expect(chip.textContent).toContain("vod.mp4");
    expect(chip.textContent).toContain("12 B");
    await waitFor(() => expect(chip.getAttribute("data-status")).toBe("done"));

    typeLink("9000000001");
    fireEvent.click(continueButton());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    const url = new URL(state.push.mock.calls[0][0], "http://app");
    expect(url.pathname).toBe("/new");
    expect(url.searchParams.get("upload")).toMatch(/^local_/);

    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
    expect(screen.queryByTestId("attached-file")).toBeNull();
  });

  it("takes a file dropped anywhere on the card and shows the drop overlay", async () => {
    await renderReady();
    const zone = screen.getByTestId("vod-dropzone");
    const transfer = {
      types: ["Files"],
      files: [video("stream.mkv")],
      dropEffect: "",
    };
    fireEvent.dragEnter(zone, { dataTransfer: transfer });
    expect(zone.getAttribute("data-dragging")).toBe("true");
    expect(screen.getByText("Drop video file")).toBeTruthy();
    fireEvent.drop(zone, { dataTransfer: transfer });
    expect(zone.getAttribute("data-dragging")).toBe("false");
    expect(screen.getByTestId("attached-file").textContent).toContain(
      "stream.mkv",
    );

    fireEvent.drop(zone, {
      dataTransfer: { types: ["Files"], files: [video("notes.txt")] },
    });
    expect(screen.getByRole("alert").textContent).toMatch(/isn't a video file/);
  });

  it("fails a broken upload with a retry", async () => {
    await renderReady();
    state.client!.uploadVideo = vi
      .fn()
      .mockRejectedValue(new TypeError("offline"));
    fireEvent.change(screen.getByLabelText("Choose a VOD video file"), {
      target: { files: [video()] },
    });
    const chip = screen.getByTestId("attached-file");
    await waitFor(() =>
      expect(chip.getAttribute("data-status")).toBe("failed"),
    );
    expect(chip.textContent).toContain("Upload failed");
    state.client!.uploadVideo = vi.fn().mockResolvedValue({
      upload_id: "upl_1",
      filename: "vod.mp4",
      size_bytes: 12,
      duration_s: 360,
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(chip.getAttribute("data-status")).toBe("done"));
  });

  it("uses a file path on this computer instead", async () => {
    await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Add a video file" }));
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: "Use a file path on this computer…",
      }),
    );
    const path = screen.getByLabelText("Video file path on this computer");
    await waitFor(() => expect(document.activeElement).toBe(path));

    typeLink("9000000001");
    fireEvent.change(path, { target: { value: "Videos/vod.mp4" } });
    fireEvent.click(continueButton());
    expect(screen.getByRole("alert").textContent).toMatch(/full path/);
    expect(state.push).not.toHaveBeenCalled();

    fireEvent.change(path, { target: { value: "C:\\Videos\\vod.mp4" } });
    fireEvent.click(continueButton());
    await waitFor(() => expect(state.push).toHaveBeenCalled());
    const url = new URL(state.push.mock.calls[0][0], "http://app");
    expect(url.searchParams.get("path")).toBe("C:\\Videos\\vod.mp4");
  });

  it("is usable again when the page comes back from the hidden cache (#184)", async () => {
    state.client!.lookupVod = vi.fn(() => new Promise<VodInfo>(() => {}));
    const view = render(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await screen.findByRole("radio", { name: "Clips" });
    typeLink("9000000001");
    fireEvent.click(continueButton());
    await waitFor(() => expect(continueButton().disabled).toBe(true));

    view.rerender(
      <Activity mode="hidden">
        <StartComposer />
      </Activity>,
    );
    view.rerender(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await flush();
    expect(continueButton().disabled).toBe(false);
    expect(continueButton().getAttribute("aria-busy")).toBeNull();
    expect((linkInput() as HTMLInputElement).value).toBe("9000000001");
  });

  it("starts empty again once an analysis was started from the setup page", async () => {
    await renderReady();
    typeLink("9000000001");
    fireEvent.change(screen.getByLabelText("Choose a VOD video file"), {
      target: { files: [video()] },
    });
    expect(screen.getByTestId("attached-file")).toBeTruthy();

    act(() => noteAnalysisStarted());
    await screen.findByRole("radio", { name: "Clips" });
    expect((linkInput() as HTMLInputElement).value).toBe("");
    expect(screen.queryByTestId("attached-file")).toBeNull();
  });

  it("doesn't pass on a file the setup page removed", async () => {
    const view = render(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await screen.findByRole("radio", { name: "Clips" });
    fireEvent.change(screen.getByLabelText("Choose a VOD video file"), {
      target: { files: [video()] },
    });
    const url = () =>
      new URL(state.push.mock.lastCall?.[0] ?? "", "http://app");
    typeLink("9000000001");
    fireEvent.click(continueButton());
    await waitFor(() => expect(state.push).toHaveBeenCalledTimes(1));
    const key = url().searchParams.get("upload") ?? "";
    expect(key).toMatch(/^local_/);

    // On the setup page the user removes the file, then goes back to the start page.
    view.rerender(
      <Activity mode="hidden">
        <StartComposer />
      </Activity>,
    );
    act(() => removeUpload(key));
    view.rerender(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await flush();
    expect(screen.queryByTestId("attached-file")).toBeNull();
    fireEvent.click(continueButton());
    await waitFor(() => expect(state.push).toHaveBeenCalledTimes(2));
    expect(url().searchParams.has("upload")).toBe(false);
  });
});
