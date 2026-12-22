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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StorageSection } from "@/components/settings/storage-section";
import { ApiRequestError } from "@/lib/api/client";
import type {
  StorageCleanupResult,
  StorageUsage,
  StorageVod,
} from "@/lib/api/types";

const state = vi.hoisted(() => ({
  cleanupStorage: vi.fn(),
  getStorage: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      cleanupStorage: state.cleanupStorage,
      getStorage: state.getStorage,
    }),
  };
});

const MB = 1024 * 1024;
const GB = 1024 * MB;

function usage(overrides: Partial<StorageUsage> = {}): StorageUsage {
  return {
    groups: [
      { id: "source_media", bytes: 2 * GB, deletable: true },
      { id: "renders", bytes: 3 * MB, deletable: true },
      { id: "working", bytes: 512, deletable: true },
      { id: "kept", bytes: 0, deletable: false },
      { id: "output_folder", bytes: 0, deletable: false },
    ],
    vods: [],
    free_bytes: 5 * GB,
    busy: false,
    ...overrides,
  };
}

function vod(overrides: Partial<StorageVod> = {}): StorageVod {
  return {
    video_id: "9000000001",
    title: "Big stream",
    channel: "streamer",
    bytes: 1 * GB,
    in_use: false,
    ...overrides,
  };
}

function result(
  target: StorageCleanupResult["target"],
  freed: number,
  remaining: StorageUsage,
  overrides: Partial<StorageCleanupResult> = {},
): StorageCleanupResult {
  return {
    target,
    video_id: null,
    freed_bytes: freed,
    deleted_files: 1,
    failed_files: 0,
    usage: remaining,
    ...overrides,
  };
}

beforeEach(() => {
  state.cleanupStorage.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("StorageSection: layout", () => {
  it("lists groups with sizes, hides empty kept rows and has no kept delete buttons", () => {
    const initial = usage();
    initial.groups = initial.groups.map((g) =>
      g.id === "kept" ? { ...g, bytes: 42 } : g,
    );
    render(<StorageSection initial={initial} mock={false} />);

    const section = screen.getByTestId("storage-section");
    expect(
      within(section).getByText("Downloaded videos and audio"),
    ).toBeTruthy();
    expect(within(section).getByText("2 GB")).toBeTruthy();
    expect(
      within(section).getByText("Rendered clips and highlights"),
    ).toBeTruthy();
    expect(within(section).getByText("3 MB")).toBeTruthy();
    expect(within(section).getByText("Working files and caches")).toBeTruthy();
    expect(within(section).getByText("512 B")).toBeTruthy();
    const keptRow = within(section)
      .getByText("Analysis results and app data")
      .closest("div");
    expect(within(keptRow!).getByText("Kept")).toBeTruthy();
    expect(within(keptRow!).queryByRole("button")).toBeNull();
    // Nothing was copied to an output folder, so there's no row for it.
    expect(
      within(section).queryByText("Copies in your output folder"),
    ).toBeNull();
    expect(within(section).getByText(/Free space on this drive:/)).toBeTruthy();
    expect(within(section).getByText("5 GB")).toBeTruthy();
    expect(
      within(section)
        .getByRole("button", { name: "Delete downloaded videos and audio" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("omits the free space line when free_bytes is null and hides zero-size actions", () => {
    const empty = usage({
      groups: [
        { id: "source_media", bytes: 0, deletable: true },
        { id: "renders", bytes: 0, deletable: true },
        { id: "working", bytes: 0, deletable: true },
        { id: "kept", bytes: 42, deletable: false },
        { id: "output_folder", bytes: 7, deletable: false },
      ],
      free_bytes: null,
    });
    render(<StorageSection initial={empty} mock={false} />);

    const section = screen.getByTestId("storage-section");
    expect(within(section).getByText("42 B")).toBeTruthy();
    expect(within(section).getByText("7 B")).toBeTruthy();
    expect(within(section).queryByText(/Free space on this drive/)).toBeNull();
    expect(
      within(section).queryByRole("button", { name: /Delete|Clear/ }),
    ).toBeNull();
  });

  it("shows the backend note in mock mode with no controls", () => {
    render(<StorageSection initial={null} mock={true} />);

    const section = screen.getByTestId("storage-section");
    expect(
      within(section).getByText(
        "Connect to the local backend to see and free up disk space.",
      ),
    ).toBeTruthy();
    expect(
      within(section).queryByRole("button", { name: /Delete|Clear/ }),
    ).toBeNull();
  });
});

describe("StorageSection: confirmation dialogs", () => {
  it("confirms the source-media action with the exact words, cancel keeps files", async () => {
    render(<StorageSection initial={usage()} mock={false} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete downloaded videos and audio",
      }),
    );

    const dialog = screen.getByRole("dialog", {
      name: "Delete downloaded videos and audio?",
    });
    expect(
      within(dialog).getByText(
        "Frees 2 GB. Results and finished clips stay. New exports download a stream again, which only works while it’s still on Twitch. YouTube videos need a re-analyze first.",
      ),
    ).toBeTruthy();
    expect(
      within(dialog)
        .getByRole("button", { name: "Cancel" })
        .hasAttribute("disabled"),
    ).toBe(false);
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.cleanupStorage).not.toHaveBeenCalled();
  });

  it("runs the source-media cleanup and shows the freed amount", async () => {
    const remaining = usage({
      groups: [
        { id: "source_media", bytes: 0, deletable: true },
        { id: "renders", bytes: 3 * MB, deletable: true },
        { id: "working", bytes: 512, deletable: true },
        { id: "kept", bytes: 0, deletable: false },
        { id: "output_folder", bytes: 0, deletable: false },
      ],
      free_bytes: 7 * GB,
    });
    state.cleanupStorage.mockResolvedValue(
      result("source_media", 2 * GB, remaining),
    );
    render(<StorageSection initial={usage()} mock={false} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete downloaded videos and audio",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete downloaded videos and audio?",
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete videos and audio" }),
    );

    const freed = await screen.findByText("Freed 2 GB.");
    expect(state.cleanupStorage).toHaveBeenCalledWith({
      target: "source_media",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The button that opened the dialog is gone: focus moves to the result, not to the page.
    await waitFor(() => expect(document.activeElement).toBe(freed));
    expect(screen.getByText("7 GB")).toBeTruthy();
    expect(screen.queryByText("2 GB")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Delete downloaded videos and audio",
      }),
    ).toBeNull();
  });

  it("confirms renders and working cleanups with their exact copy", async () => {
    state.cleanupStorage
      .mockResolvedValueOnce(result("renders", 3 * MB, usage()))
      .mockResolvedValueOnce(result("working", 512, usage()));
    render(<StorageSection initial={usage()} mock={false} />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete rendered clips and highlights",
      }),
    );
    let dialog = screen.getByRole("dialog", {
      name: "Delete rendered clips and highlights?",
    });
    expect(
      within(dialog).getByText(
        "Frees 3 MB. This includes clips kept from analyses you deleted. You have no copies in an output folder, so these are the only ones. Opening an analysis makes its clips again.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Delete clips and highlights",
      }),
    );
    expect(await screen.findByText("Freed 3 MB.")).toBeTruthy();
    expect(state.cleanupStorage).toHaveBeenLastCalledWith({
      target: "renders",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Delete working files and caches" }),
    );
    dialog = screen.getByRole("dialog", {
      name: "Clear working files and caches?",
    });
    expect(
      within(dialog).getByText(
        "Frees 512 B. These are made again when needed. Results, clips and settings stay.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Clear working files" }),
    );
    expect(await screen.findByText("Freed 512 B.")).toBeTruthy();
    expect(state.cleanupStorage).toHaveBeenLastCalledWith({
      target: "working",
    });
  });

  it("frees the videos you added on their own, and says what needs them again", async () => {
    const withUploads = (bytes: number) =>
      usage({
        groups: [
          { id: "source_media", bytes: 2 * GB, deletable: true },
          { id: "uploads", bytes, deletable: true },
          { id: "renders", bytes: 0, deletable: true },
          { id: "working", bytes: 0, deletable: true },
          { id: "kept", bytes: 0, deletable: false },
          { id: "output_folder", bytes: 0, deletable: false },
        ],
      });
    state.cleanupStorage.mockResolvedValue(
      result("uploads", 4 * GB, withUploads(0)),
    );
    render(<StorageSection initial={withUploads(4 * GB)} mock={false} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Delete videos you added" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete the videos you added?",
    });
    expect(
      within(dialog).getByText(
        "Frees 4 GB. Your original files, results and finished clips stay. To preview or export from one of these videos again, you’ll need to add it and analyze it again.",
      ),
    ).toBeTruthy();
    expect(state.cleanupStorage).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete videos" }),
    );
    await waitFor(() =>
      expect(state.cleanupStorage).toHaveBeenCalledWith({ target: "uploads" }),
    );
  });

  it("offers nothing to delete on a server that only shows the sizes", () => {
    const initial = usage({ vods: [vod()] });
    initial.groups = initial.groups.map((g) => ({ ...g, deletable: false }));
    render(<StorageSection initial={initial} mock={false} />);
    expect(screen.getByText("2 GB")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /^Delete/ })).toEqual([]);
    expect(screen.queryByText("Delete one video’s downloads")).toBeNull();
  });

  it("shows the pending label while a cleanup runs", async () => {
    let resolve!: (value: StorageCleanupResult) => void;
    state.cleanupStorage.mockReturnValue(
      new Promise<StorageCleanupResult>((done) => {
        resolve = done;
      }),
    );
    render(<StorageSection initial={usage()} mock={false} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Delete working files and caches" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Clear working files and caches?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Clear working files" }),
    );
    expect(
      within(dialog)
        .getByRole("button", { name: "Clearing…" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      within(dialog)
        .getByRole("button", { name: "Cancel" })
        .hasAttribute("disabled"),
    ).toBe(true);
    resolve(result("working", 512, usage()));
    expect(await screen.findByText("Freed 512 B.")).toBeTruthy();
  });

  it("reports files that could not be removed", async () => {
    const remaining = usage();
    remaining.groups = remaining.groups.map((g) =>
      g.id === "working" ? { ...g, bytes: 100 } : g,
    );
    state.cleanupStorage.mockResolvedValue(
      result("working", 412, remaining, { failed_files: 1, deleted_files: 2 }),
    );
    render(<StorageSection initial={usage()} mock={false} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Delete working files and caches" }),
    );
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Clear working files and caches?" }),
      ).getByRole("button", { name: "Clear working files" }),
    );

    expect(
      await screen.findByText(
        "Freed 412 B. 1 file couldn’t be removed. Close anything using them and try again.",
      ),
    ).toBeTruthy();
  });

  it("shows the server's error in the dialog and keeps it open", async () => {
    state.cleanupStorage.mockRejectedValue(
      new ApiRequestError(409, {
        code: "storage_in_use",
        message:
          "A job or clip render is still running. Wait for it to finish, then try again.",
        details: null,
      }),
    );
    render(<StorageSection initial={usage()} mock={false} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete rendered clips and highlights",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete rendered clips and highlights?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Delete clips and highlights",
      }),
    );

    expect(
      await within(dialog).findByText(
        "A job or clip render is still running. Wait for it to finish, then try again.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("dialog", {
        name: "Delete rendered clips and highlights?",
      }),
    ).toBeTruthy();
    expect(state.cleanupStorage).toHaveBeenCalledTimes(1);
  });
});

describe("StorageSection: busy and per-VOD cleanup", () => {
  it("disables the three group buttons while busy and explains why", () => {
    render(
      <StorageSection
        initial={usage({
          busy: true,
          vods: [
            vod({ in_use: true }),
            vod({
              video_id: "9000000002",
              title: "Other stream",
              channel: "someone",
              bytes: 2 * GB,
              in_use: false,
            }),
          ],
        })}
        mock={false}
      />,
    );

    expect(
      screen.getByText(
        "A job or render is running. Wait for it to finish to free space.",
      ),
    ).toBeTruthy();
    for (const name of [
      "Delete downloaded videos and audio",
      "Delete rendered clips and highlights",
      "Delete working files and caches",
    ]) {
      expect(
        screen.getByRole("button", { name }).hasAttribute("disabled"),
      ).toBe(true);
    }
    expect(screen.getByText("In use")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Delete downloaded media for Big stream" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen
        .getByRole("button", {
          name: "Delete downloaded media for Other stream",
        })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("reads the sizes again while busy, until the buttons work", async () => {
    vi.useFakeTimers();
    try {
      state.getStorage.mockResolvedValue(usage({ free_bytes: 6 * GB }));
      render(<StorageSection initial={usage({ busy: true })} mock={false} />);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByText("6 GB")).toBeTruthy();
      expect(
        screen
          .getByRole("button", { name: "Delete downloaded videos and audio" })
          .hasAttribute("disabled"),
      ).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(20_000));
      expect(state.getStorage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the page's newer sizes when Settings is opened again", () => {
    const view = render(
      <StorageSection initial={usage({ free_bytes: 5 * GB })} mock={false} />,
    );
    view.rerender(
      <StorageSection initial={usage({ free_bytes: 9 * GB })} mock={false} />,
    );
    expect(screen.getByText("9 GB")).toBeTruthy();
  });

  it("lists videos under Delete one video's downloads and confirms one VOD", async () => {
    const remaining = usage({
      vods: [
        vod({ video_id: "9000000002", title: "Other stream", bytes: 700 }),
      ],
    });
    state.cleanupStorage.mockResolvedValue(
      result("source_media", 1 * GB, remaining, { video_id: "9000000001" }),
    );
    render(
      <StorageSection
        initial={usage({
          vods: [
            vod({ title: "Big stream", channel: "streamer" }),
            vod({
              video_id: "9000000002",
              title: "Other stream",
              channel: "someone",
              bytes: 2 * GB,
            }),
          ],
        })}
        mock={false}
      />,
    );

    expect(screen.getByText("Delete one video’s downloads")).toBeTruthy();
    expect(screen.getByText("streamer")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete downloaded media for Big stream",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete downloaded media for “Big stream”?",
    });
    expect(
      within(dialog).getByText(
        "Frees 1 GB. Results and finished clips stay. New exports download it again, which only works while the stream is still on Twitch.",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete media" }),
    );

    expect(await screen.findByText("Freed 1 GB.")).toBeTruthy();
    expect(state.cleanupStorage).toHaveBeenCalledWith({
      target: "source_media",
      video_id: "9000000001",
    });
  });

  it("names re-analyze for a YouTube video and falls back to the video ID", () => {
    render(
      <StorageSection
        initial={usage({
          vods: [
            vod({
              video_id: "yt-AbCdEfGhIjK",
              title: null,
              channel: null,
              bytes: 2 * GB,
            }),
          ],
        })}
        mock={false}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Delete downloaded media for yt-AbCdEfGhIjK",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete downloaded media for “yt-AbCdEfGhIjK”?",
    });
    expect(
      within(dialog).getByText(
        "Frees 2 GB. Results and finished clips stay. To preview or export it again, re-analyze the video.",
      ),
    ).toBeTruthy();
  });

  it("hides the per-video list when no VOD has source media", () => {
    render(<StorageSection initial={usage({ vods: [] })} mock={false} />);
    expect(screen.queryByText("Delete one video’s downloads")).toBeNull();
  });
});

describe("StorageSection: dialog keyboard behaviour", () => {
  it("returns focus to the trigger after closing the dialog", async () => {
    render(<StorageSection initial={usage()} mock={false} />);
    const trigger = screen.getByRole("button", {
      name: "Delete rendered clips and highlights",
    });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", {
      name: "Delete rendered clips and highlights?",
    });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });
});
