// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  channelLibraryHref,
  ResultsBackLink,
  ResultsHeader,
} from "@/components/results/results-header";
import type { VodSummary } from "@/lib/api/types";

function vod(overrides: Partial<VodSummary> = {}): VodSummary {
  return {
    video_id: "2941757172",
    title: "Clutch or kick",
    broadcaster_id: "b1",
    broadcaster_display_name: "StreamerOne",
    duration_s: 7260,
    created_at: "2026-11-26T15:02:00Z",
    ...overrides,
  };
}

interface HeaderProps {
  vod?: VodSummary;
  thumbnailUrl?: string | null;
  channel?: string | null;
  avatarUrl?: string | null;
  reused?: boolean;
  range?: string | null;
  onReanalyze?: () => void;
  onDismissReused?: () => void;
}

function renderHeader(props: HeaderProps = {}) {
  return render(
    <ResultsHeader
      vod={props.vod ?? vod()}
      thumbnailUrl={
        props.thumbnailUrl === undefined
          ? "https://img/thumb.jpg"
          : props.thumbnailUrl
      }
      channel={props.channel === undefined ? "streamerone" : props.channel}
      avatarUrl={props.avatarUrl ?? null}
      reused={props.reused ?? false}
      range={props.range ?? null}
      onReanalyze={props.onReanalyze ?? (() => undefined)}
      onDismissReused={props.onDismissReused ?? (() => undefined)}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("channelLibraryHref", () => {
  it("is null without a channel value and trims and encodes one with it", () => {
    expect(channelLibraryHref(null)).toBeNull();
    expect(channelLibraryHref(undefined)).toBeNull();
    expect(channelLibraryHref("")).toBeNull();
    expect(channelLibraryHref("   ")).toBeNull();
    expect(channelLibraryHref("someone")).toBe("/library?channel=someone");
    expect(channelLibraryHref("  someone  ")).toBe("/library?channel=someone");
    expect(channelLibraryHref("a b&c")).toBe("/library?channel=a%20b%26c");
  });
});

describe("ResultsBackLink", () => {
  it("goes to the Library, highlighting the job when there is one", () => {
    const { rerender } = render(<ResultsBackLink jobId={null} />);
    const link = screen.getByRole("link", { name: /Library/ });
    expect(link.getAttribute("href")).toBe("/library");

    rerender(<ResultsBackLink jobId="job_1" />);
    expect(
      screen.getByRole("link", { name: /Library/ }).getAttribute("href"),
    ).toBe("/library?highlight=job_1");

    rerender(<ResultsBackLink jobId="a/b c" />);
    expect(
      screen.getByRole("link", { name: /Library/ }).getAttribute("href"),
    ).toBe("/library?highlight=a%2Fb%20c");
  });
});

describe("ResultsHeader", () => {
  it("names the VOD, its channel, date and length, with Twitch links", () => {
    const { container } = renderHeader();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Clutch or kick",
    );

    const channelLink = screen.getByRole("link", {
      name: "StreamerOne's analyses in the Library",
    });
    expect(channelLink.getAttribute("href")).toBe(
      "/library?channel=streamerone",
    );

    expect(container.textContent).toContain("Nov 26, 2026");
    // The length is shown on the thumbnail and said in plain text.
    expect(container.textContent).toContain("2:01:00 long");
    const thumbnail = screen.getByTestId("results-thumbnail");
    expect(thumbnail.tagName).toBe("A");
    expect(thumbnail.getAttribute("href")).toBe(
      "https://www.twitch.tv/videos/2941757172",
    );
    expect(thumbnail.getAttribute("target")).toBe("_blank");
    expect(thumbnail.getAttribute("tabindex")).toBe("-1");
    expect(thumbnail.textContent).toContain("2:01:00");

    const watch = screen.getByRole("link", {
      name: "Watch the VOD on Twitch",
    });
    expect(watch.getAttribute("href")).toBe(
      "https://www.twitch.tv/videos/2941757172",
    );
    expect(watch.getAttribute("rel")).toContain("noreferrer");
  });

  it("trims the channel value before linking to the Library", () => {
    renderHeader({ channel: "  streamerone  " });
    expect(
      screen
        .getByRole("link", { name: /analyses in the Library/ })
        .getAttribute("href"),
    ).toBe("/library?channel=streamerone");
  });

  it("labels the watch link for YouTube videos", () => {
    renderHeader({ vod: vod({ video_id: "yt-abcdefghijk" }) });
    const watch = screen.getByRole("link", {
      name: "Watch the video on YouTube",
    });
    expect(watch.getAttribute("href")).toBe(
      "https://www.youtube.com/watch?v=abcdefghijk",
    );
  });

  it("has no watch links for an ID that is neither Twitch nor YouTube", () => {
    renderHeader({ vod: vod({ video_id: "not-an-id" }) });
    expect(screen.queryByRole("link", { name: /Watch the/ })).toBeNull();
    const thumbnail = screen.getByTestId("results-thumbnail");
    expect(thumbnail.tagName).toBe("DIV");
  });

  it("falls back to the video ID when the VOD has no title", () => {
    renderHeader({ vod: vod({ title: "" }) });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "VOD 2941757172",
    );
  });

  it("shows the channel as plain text when the Library cannot filter by it", () => {
    renderHeader({ channel: null });
    const name = screen.getByText("StreamerOne");
    expect(name.closest("a")).toBeNull();
    expect(
      screen.queryByRole("link", { name: /analyses in the Library/ }),
    ).toBeNull();
  });

  it("omits the channel altogether when the VOD names none", () => {
    renderHeader({
      vod: vod({ broadcaster_display_name: "" }),
      channel: "streamerone",
    });
    expect(
      screen.queryByRole("link", { name: /analyses in the Library/ }),
    ).toBeNull();
    expect(screen.queryByText("StreamerOne")).toBeNull();
  });

  it("glows with the thumbnail when there is one and shows a placeholder without", () => {
    const { rerender } = renderHeader({
      thumbnailUrl: "https://img/thumb.jpg",
    });
    const glow = screen.getByTestId("results-header-glow");
    expect(glow.querySelector("img")?.getAttribute("src")).toBe(
      "https://img/thumb.jpg",
    );
    expect(
      screen
        .getByTestId("results-thumbnail")
        .querySelector("img")
        ?.getAttribute("src"),
    ).toBe("https://img/thumb.jpg");

    rerender(
      <ResultsHeader
        vod={vod()}
        thumbnailUrl={null}
        channel="streamerone"
        reused={false}
        onReanalyze={() => undefined}
        onDismissReused={() => undefined}
      />,
    );
    expect(screen.queryByTestId("results-header-glow")).toBeNull();
    expect(
      screen.getByTestId("results-thumbnail").querySelector("img"),
    ).toBeNull();
  });

  it("omits the date and lengths for a VOD that has neither", () => {
    const { container } = renderHeader({
      vod: vod({ created_at: "", duration_s: 0 }),
    });
    expect(container.textContent).not.toContain("long");
    expect(screen.getByTestId("results-thumbnail").textContent).not.toMatch(
      /\d+:\d\d/,
    );
  });

  it("shows what part of the VOD was analyzed only when given a range", () => {
    const { rerender } = renderHeader({ range: "30:00–50:00 (20 min)" });
    expect(screen.getByTestId("analysis-range").textContent).toBe(
      "Analyzed 30:00–50:00 (20 min)",
    );

    rerender(
      <ResultsHeader
        vod={vod()}
        thumbnailUrl={null}
        reused={false}
        onReanalyze={() => undefined}
        onDismissReused={() => undefined}
      />,
    );
    expect(screen.queryByTestId("analysis-range")).toBeNull();
  });

  it("calls onReanalyze from its button", () => {
    const onReanalyze = vi.fn();
    renderHeader({ onReanalyze });
    fireEvent.click(screen.getByRole("button", { name: /Re-analyze/ }));
    expect(onReanalyze).toHaveBeenCalledOnce();
  });
});

describe("ResultsHeader reused analysis", () => {
  it("explains earlier clips, makes Re-analyze primary, and dismisses", () => {
    const onDismissReused = vi.fn();
    const { rerender } = renderHeader({ reused: true, onDismissReused });

    const note = screen.getByTestId("reused-note");
    expect(note.getAttribute("role")).toBe("status");
    expect(note.textContent).toContain(
      "These are the clips from your earlier analysis of this VOD.",
    );
    const reanalyze = screen.getByRole("button", { name: /Re-analyze/ });
    expect(reanalyze.className.split(" ")).toContain("bg-primary");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismissReused).toHaveBeenCalledOnce();

    rerender(
      <ResultsHeader
        vod={vod()}
        thumbnailUrl={null}
        reused={false}
        onReanalyze={() => undefined}
        onDismissReused={() => undefined}
      />,
    );
    expect(screen.queryByTestId("reused-note")).toBeNull();
    const quiet = screen.getByRole("button", { name: /Re-analyze/ });
    expect(quiet.className.split(" ")).toContain("bg-surface-control");
    expect(quiet.className.split(" ")).not.toContain("bg-primary");
  });
});
