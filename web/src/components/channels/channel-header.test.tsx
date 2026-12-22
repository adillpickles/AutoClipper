// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ChannelHeader,
  type ProcessAllProgress,
} from "@/components/channels/channel-header";
import type { StateCounts } from "@/components/channels/vod-state";
import type { TrackedChannel } from "@/lib/tracked-channels";

const state = vi.hoisted(() => ({ ledgerWritable: true }));

vi.mock("@/components/channels/queue-ledger", () => ({
  useLedgerWritable: () => state.ledgerWritable,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => {
    const props = { ...rest };
    delete props.scroll;
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  },
}));

function channel(overrides: Partial<TrackedChannel> = {}): TrackedChannel {
  return {
    login: "someone",
    display_name: "Someone",
    profile_image_url: null,
    added_at: "2026-11-01T00:00:00Z",
    seen_vod_ids: null,
    auto_process: null,
    ...overrides,
  };
}

interface HeaderProps {
  channel?: TrackedChannel;
  variant?: "page" | "row";
  counts?: StateCounts;
  fresh?: number;
  processable?: number;
  progress?: ProcessAllProgress | null;
  profileName?: string | null;
  listed?: boolean;
  newestCreatedAt?: string | null;
  vodCount?: number;
  onProcessAll?: () => void;
  onAutoChange?: (on: boolean, newestCreatedAt: string | null) => void;
  actions?: ReactNode;
  headingId?: string;
}

function renderHeader(props: HeaderProps = {}) {
  return render(
    <ChannelHeader
      channel={props.channel ?? channel()}
      variant={props.variant ?? "page"}
      counts={props.counts ?? { analyzed: 0, active: 0, open: 0 }}
      fresh={props.fresh ?? 0}
      processable={props.processable ?? 0}
      progress={props.progress ?? null}
      profileName={props.profileName ?? null}
      listed={props.listed ?? true}
      newestCreatedAt={
        props.newestCreatedAt === undefined
          ? "2026-11-29T18:00:00Z"
          : props.newestCreatedAt
      }
      vodCount={props.vodCount ?? 0}
      onProcessAll={props.onProcessAll ?? (() => undefined)}
      onAutoChange={props.onAutoChange ?? (() => undefined)}
      actions={props.actions}
      headingId={props.headingId}
    />,
  );
}

const autoSwitch = () =>
  screen.getByRole("switch", {
    name: "Auto-process new VODs",
  }) as HTMLButtonElement;
const switchNote = () =>
  document.getElementById(autoSwitch().getAttribute("aria-describedby") ?? "")
    ?.textContent;

beforeEach(() => {
  state.ledgerWritable = true;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ChannelHeader variants", () => {
  it("is a page heading in page variant, with no View all link", () => {
    renderHeader({ variant: "page", headingId: "channel-heading" });
    const heading = screen.getByRole("heading", { level: 1, name: "Someone" });
    expect(heading.id).toBe("channel-heading");
    expect(screen.queryByRole("link", { name: /View all/ })).toBeNull();
    // The name itself is not a link on its own page.
    expect(within(heading).queryByRole("link")).toBeNull();
  });

  it("links the name and View all to the channel in row variant", () => {
    renderHeader({ variant: "row", vodCount: 7, headingId: "row-heading" });
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading.id).toBe("row-heading");
    const name = within(heading).getByRole("link", { name: "Someone" });
    expect(name.getAttribute("href")).toBe("/channels?channel=someone");

    const viewAll = screen.getByRole("link", {
      name: "View all from Someone",
    });
    expect(viewAll.getAttribute("href")).toBe("/channels?channel=someone");
    expect(viewAll.textContent).toContain("View all 7");
  });

  it("omits the count from View all until VODs are listed", () => {
    renderHeader({ variant: "row", vodCount: 0 });
    const viewAll = screen.getByRole("link", {
      name: "View all from Someone",
    });
    expect(viewAll.textContent.trim()).toBe("View all");
  });

  it("renders extra actions after its own controls", () => {
    renderHeader({
      actions: <a href="https://twitch.tv/someone">Twitch</a>,
    });
    expect(
      screen.getByRole("link", { name: "Twitch" }).getAttribute("href"),
    ).toBe("https://twitch.tv/someone");
  });
});

describe("ChannelHeader stats", () => {
  it("shows nothing when no VOD is processed, active or new", () => {
    renderHeader();
    expect(screen.queryByText(/processed|in progress/)).toBeNull();
    expect(screen.queryByText(/^\d+ new$/)).toBeNull();
  });

  it("links processed VODs to the Library filtered to done for this channel", () => {
    renderHeader({ counts: { analyzed: 1, active: 0, open: 4 } });
    const link = screen.getByRole("link", { name: "1 processed" });
    expect(link.getAttribute("href")).toBe(
      "/library?state=done&channel=someone",
    );
  });

  it("links in-progress VODs to the Library filtered to this channel", () => {
    renderHeader({ counts: { analyzed: 0, active: 2, open: 4 } });
    const link = screen.getByRole("link", { name: "2 in progress" });
    expect(link.getAttribute("href")).toBe("/library?channel=someone");
    expect(screen.queryByText(/processed/)).toBeNull();
  });

  it("shows new VODs as plain text, not a link", () => {
    renderHeader({ fresh: 3 });
    const fresh = screen.getByText("3 new");
    expect(fresh.closest("a")).toBeNull();
    expect(screen.queryByRole("link", { name: "3 new" })).toBeNull();
  });

  it("shows all three stats together", () => {
    renderHeader({
      counts: { analyzed: 5, active: 1, open: 2 },
      fresh: 1,
    });
    expect(screen.getByRole("link", { name: "5 processed" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "1 in progress" })).toBeTruthy();
    expect(screen.getByText("1 new")).toBeTruthy();
  });
});

describe("ChannelHeader auto-process switch", () => {
  it("turns on from the newest listed VOD and off again", () => {
    const onAutoChange = vi.fn();
    const { rerender } = renderHeader({ onAutoChange, listed: true });
    const toggle = autoSwitch();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
    expect(switchNote()).toBe("Runs while AutoClipper is open");

    fireEvent.click(toggle);
    expect(onAutoChange).toHaveBeenCalledWith(true, "2026-11-29T18:00:00Z");

    rerender(
      <ChannelHeader
        channel={channel({
          auto_process: {
            since: "2026-11-29T18:00:00Z",
            after: "2026-11-29T18:00:00Z",
          },
        })}
        variant="page"
        counts={{ analyzed: 0, active: 0, open: 0 }}
        fresh={0}
        processable={0}
        progress={null}
        profileName={null}
        listed
        newestCreatedAt="2026-11-29T18:00:00Z"
        vodCount={0}
        onProcessAll={() => undefined}
        onAutoChange={onAutoChange}
      />,
    );
    expect(autoSwitch().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(autoSwitch());
    expect(onAutoChange).toHaveBeenLastCalledWith(
      false,
      "2026-11-29T18:00:00Z",
    );
  });

  it("sends a null newest VOD when the channel has none listed yet", () => {
    const onAutoChange = vi.fn();
    renderHeader({ onAutoChange, newestCreatedAt: null });
    fireEvent.click(autoSwitch());
    expect(onAutoChange).toHaveBeenCalledWith(true, null);
  });

  it("cannot be turned on before the VODs are listed, but can be turned off", () => {
    const { rerender } = renderHeader({ listed: false });
    expect(autoSwitch().disabled).toBe(true);
    expect(switchNote()).toBe("Can be turned on once the VODs are listed");

    rerender(
      <ChannelHeader
        channel={channel({
          auto_process: { since: "2026-11-29T18:00:00Z", after: null },
        })}
        variant="page"
        counts={{ analyzed: 0, active: 0, open: 0 }}
        fresh={0}
        processable={0}
        progress={null}
        profileName={null}
        listed={false}
        newestCreatedAt={null}
        vodCount={0}
        onProcessAll={() => undefined}
        onAutoChange={() => undefined}
      />,
    );
    expect(autoSwitch().disabled).toBe(false);
    expect(autoSwitch().getAttribute("aria-checked")).toBe("true");
  });

  it("shows the pulsing dot only while on and able to save its queue", () => {
    const { container, rerender } = renderHeader({
      channel: channel({
        auto_process: { since: "2026-11-29T18:00:00Z", after: null },
      }),
    });
    const dot = () => container.querySelector(".size-1\\.5.rounded-full");
    expect(dot()).toBeTruthy();

    state.ledgerWritable = false;
    rerender(
      <ChannelHeader
        channel={channel({
          auto_process: { since: "2026-11-29T18:00:00Z", after: null },
        })}
        variant="page"
        counts={{ analyzed: 0, active: 0, open: 0 }}
        fresh={0}
        processable={0}
        progress={null}
        profileName={null}
        listed
        newestCreatedAt={null}
        vodCount={0}
        onProcessAll={() => undefined}
        onAutoChange={() => undefined}
      />,
    );
    expect(dot()).toBeNull();
    expect(switchNote()).toBe("Paused: this browser can't save its queue");
    // Paused replaces the waiting note even before the VODs are listed.
    expect(autoSwitch().getAttribute("aria-describedby")).toBeTruthy();
  });
});

describe("ChannelHeader Process all", () => {
  it("is absent until the VODs are listed", () => {
    renderHeader({ listed: false, processable: 4 });
    expect(screen.queryByRole("button", { name: /Process all/ })).toBeNull();
  });

  it("is inert when every VOD is already processed or on its way", () => {
    const onProcessAll = vi.fn();
    renderHeader({ processable: 0, onProcessAll });
    const button = screen.getByRole("button", { name: /Process all/ });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(onProcessAll).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Process all" })).toBeNull();
  });

  it("confirms one VOD with the default profile, and Cancel sends nothing", () => {
    const onProcessAll = vi.fn();
    renderHeader({ processable: 1, profileName: null, onProcessAll });
    const button = screen.getByRole("button", { name: /Process all/ });
    expect(button.textContent).toContain("1");

    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Process all" });
    expect(dialog.textContent).toContain("Process 1 VOD?");
    expect(dialog.textContent).toContain("It joins the queue and runs");
    expect(dialog.textContent).toContain("your default profile");
    expect(onProcessAll).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Process all" })).toBeNull();
    expect(onProcessAll).not.toHaveBeenCalled();
  });

  it("names the chosen profile for many VODs and queues on confirm", () => {
    const onProcessAll = vi.fn();
    renderHeader({ processable: 3, profileName: "Clips", onProcessAll });
    fireEvent.click(screen.getByRole("button", { name: /Process all/ }));

    const dialog = screen.getByRole("dialog", { name: "Process all" });
    expect(dialog.textContent).toContain("Process 3 VODs?");
    expect(dialog.textContent).toContain("They join the queue and run");
    expect(dialog.textContent).toContain("your Clips profile");

    fireEvent.click(within(dialog).getByRole("button", { name: "Process 3" }));
    expect(onProcessAll).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Process all" })).toBeNull();
  });

  it("says a YouTube channel's videos are downloaded whole", () => {
    renderHeader({
      channel: channel({ login: "yt:UCMockVideos000000000000" }),
      processable: 3,
    });
    fireEvent.click(screen.getByRole("button", { name: /Process all/ }));
    const dialog = screen.getByRole("dialog", { name: "Process all" });
    expect(dialog.textContent).toContain("Process 3 videos?");
    expect(dialog.textContent).toContain("Each whole video is downloaded");
  });

  it("shows queuing progress as a disabled, polite status", () => {
    renderHeader({
      processable: 5,
      progress: { done: 2, total: 5 },
    });
    const button = screen.getByRole("button", {
      name: /Queuing 2 of 5/,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-live")).toBe("polite");
    expect(screen.queryByRole("button", { name: /^Process all/ })).toBeNull();
  });
});
