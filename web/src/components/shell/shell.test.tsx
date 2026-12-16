// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/shell/app-shell";
import { FocusTopBar } from "@/components/shell/focus-shell";
import {
  ACTIVE_JOBS_POLL_MS,
  FAILED_POLL_RETRY_MS,
  NAVIGATION_REFRESH_MIN_MS,
  RUNNING_JOBS_POLL_MS,
} from "@/components/shell/running-jobs";
import {
  SIDEBAR_INIT_SCRIPT,
  SIDEBAR_STORAGE_KEY,
} from "@/components/shell/sidebar-state";
import { Breadcrumbs, TopBarTitle } from "@/components/shell/top-bar-title";
import { JOBS_CHANGED_EVENT } from "@/lib/api/events";
import { createMockClient, MOCK_STEP_MS, resetMockStore } from "@/lib/api/mock";
import { LINK_FOCUS_EVENT, takeLinkFocus } from "@/lib/link-focus";

const state = vi.hoisted(() => ({
  mockMode: true,
  pathname: "/",
  running: 0,
  queued: 0,
  getJobCounts: vi.fn(),
  getHealth: vi.fn(),
  getPreflight: vi.fn(),
  getToolSetup: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
}));

// Links render as anchors that never navigate (jsdom can't).
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
  } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        event.preventDefault();
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/client", () => ({
  isDesktopConfigMissing: () => false,
  isMockMode: () => state.mockMode,
  getApiClient: () => ({
    getJobCounts: state.getJobCounts,
    getHealth: state.getHealth,
    getPreflight: state.getPreflight,
    getToolSetup: state.getToolSetup,
  }),
}));

const sidebar = () => screen.getByRole("navigation", { name: "Primary" });
const flush = () => act(async () => undefined);

beforeEach(() => {
  state.mockMode = true;
  state.pathname = "/";
  state.running = 0;
  state.queued = 0;
  state.getJobCounts.mockImplementation(async () => ({
    running: state.running,
    queued: state.queued,
  }));
  state.getToolSetup.mockResolvedValue({ state: "idle", items: [] });
  localStorage.clear();
  document.documentElement.dataset.sidebar = "collapsed";
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("sidebar", () => {
  it("links Home, Channels, Library and Settings and marks the current page", async () => {
    state.pathname = "/library/";
    render(<AppShell>page</AppShell>);
    const nav = sidebar();
    const link = (name: string) =>
      within(nav).getByRole("link", { name: new RegExp(`^${name}$`) });

    expect(link("Home").getAttribute("href")).toBe("/");
    expect(link("Channels").getAttribute("href")).toBe("/channels");
    expect(link("Settings").getAttribute("href")).toBe("/settings");
    // How it works is read once: it lives in Settings, not the navigation.
    expect(
      within(nav).queryByRole("link", { name: /How it works/ }),
    ).toBeNull();
    expect(link("Library").getAttribute("aria-current")).toBe("page");
    expect(link("Home").getAttribute("aria-current")).toBeNull();
    // The New button starts an analysis on the start page, with its link box focused.
    const news = within(nav).getAllByRole("link", { name: "New analysis" });
    expect(news.every((a) => a.getAttribute("href") === "/")).toBe(true);
    const focusAsked = vi.fn();
    window.addEventListener(LINK_FOCUS_EVENT, focusAsked);
    fireEvent.click(news[0]);
    window.removeEventListener(LINK_FOCUS_EVENT, focusAsked);
    expect(focusAsked).toHaveBeenCalledTimes(1);
    expect(takeLinkFocus()).toBe(true);
    await flush();
  });

  it("marks Library on a job's pages", async () => {
    state.pathname = "/jobs/job_1/results";
    render(<AppShell>page</AppShell>);
    expect(
      within(sidebar())
        .getByRole("link", { name: /^Library$/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    await flush();
  });

  it("starts collapsed, shows rail tooltips, and remembers expanding", async () => {
    render(<AppShell>page</AppShell>);
    expect(document.documentElement.dataset.sidebar).toBe("collapsed");

    // Rail items show their name as a tooltip on keyboard focus.
    const home = within(sidebar()).getByRole("link", { name: /^Home$/ });
    act(() => home.focus());
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toBe(
      "Home",
    );
    act(() => home.blur());

    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand sidebar" }),
    );
    expect(document.documentElement.dataset.sidebar).toBe("expanded");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("expanded");

    // Expanded, the labels are visible, so the tooltips are off.
    act(() => home.focus());
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    act(() => home.blur());

    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Collapse sidebar" }),
    );
    expect(document.documentElement.dataset.sidebar).toBe("collapsed");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("collapsed");
    await flush();
  });

  it("keeps keyboard focus on the toggle when it expands and collapses", async () => {
    render(<AppShell>page</AppShell>);
    await flush();
    const toggle = within(sidebar()).getByRole("button", {
      name: "Expand sidebar",
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.focus());

    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("Collapse sidebar");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("Expand sidebar");
    // One toggle in the sidebar, whatever the state.
    expect(
      within(sidebar()).getAllByRole("button", { name: /sidebar/i }),
    ).toHaveLength(1);
  });

  it("restores the remembered state before the first paint", () => {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, "expanded");
    document.documentElement.dataset.sidebar = "";
    new Function(SIDEBAR_INIT_SCRIPT)();
    expect(document.documentElement.dataset.sidebar).toBe("expanded");

    localStorage.setItem(SIDEBAR_STORAGE_KEY, "nonsense");
    new Function(SIDEBAR_INIT_SCRIPT)();
    expect(document.documentElement.dataset.sidebar).toBe("collapsed");
  });
});

describe("active jobs indicator", () => {
  it("shows the running count, links to running analyses and keeps polling", async () => {
    vi.useFakeTimers();
    state.running = 2;
    render(<AppShell>page</AppShell>);
    await flush();

    expect(state.getJobCounts).toHaveBeenCalledTimes(1);
    const links = within(sidebar()).getAllByRole("link", { name: "2 running" });
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].getAttribute("href")).toBe("/library?state=running");

    // Something is active, so the next check comes sooner.
    state.running = 0;
    await act(async () => {
      vi.advanceTimersByTime(ACTIVE_JOBS_POLL_MS);
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);
    expect(
      within(sidebar()).queryByRole("link", { name: /running|queued/ }),
    ).toBeNull();

    // Idle: every 10 s.
    await act(async () => {
      vi.advanceTimersByTime(RUNNING_JOBS_POLL_MS - 1);
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(3);
  });

  it("shows queued work when nothing runs yet", async () => {
    state.queued = 1;
    render(<AppShell>page</AppShell>);
    await flush();
    const link = within(sidebar()).getAllByRole("link", {
      name: "1 queued",
    })[0];
    expect(link.getAttribute("href")).toBe("/library?state=queued");
  });

  it("shows one running job and one queued job for different VODs", async () => {
    resetMockStore();
    let now = Date.UTC(2026, 11, 8);
    const client = createMockClient(() => now);
    await client.createJob({ vod: "9000000001" });
    await client.createJob({ vod: "9000000002" });
    now += MOCK_STEP_MS;
    state.getJobCounts.mockImplementation(() => client.getJobCounts());
    render(<AppShell>page</AppShell>);
    await flush();

    const links = within(sidebar()).getAllByRole("link", {
      name: "1 running · 1 queued",
    });
    expect(links[0].getAttribute("href")).toBe("/library?state=running");
  });

  it("refreshes at once when jobs change and after navigating", async () => {
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const { rerender } = render(<AppShell>page</AppShell>);
    await flush();
    expect(state.getJobCounts).toHaveBeenCalledTimes(1);

    state.queued = 1;
    await act(async () => {
      window.dispatchEvent(new Event(JOBS_CHANGED_EVENT));
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);
    expect(
      within(sidebar()).getAllByRole("link", { name: "1 queued" }).length,
    ).toBeGreaterThan(0);

    // Creating a job and then opening a page asks once: the check that followed the job
    // change is fresh enough.
    state.pathname = "/library";
    rerender(<AppShell>page</AppShell>);
    await flush();
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);

    // A later navigation checks again.
    now += NAVIGATION_REFRESH_MIN_MS;
    state.pathname = "/jobs/job_1";
    state.queued = 0;
    state.running = 1;
    rerender(<AppShell>page</AppShell>);
    await flush();
    expect(state.getJobCounts).toHaveBeenCalledTimes(3);
    expect(
      within(sidebar()).getAllByRole("link", { name: "1 running" }).length,
    ).toBeGreaterThan(0);
    clock.mockRestore();
  });

  it("retries a failed check after 2 s, backing off to the idle interval", async () => {
    vi.useFakeTimers();
    state.getJobCounts.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<AppShell>page</AppShell>);
    await flush();
    expect(state.getJobCounts).toHaveBeenCalledTimes(1);

    const after = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
      });
    };
    // 2 s, then 4 s, then 8 s, then every 10 s.
    await after(FAILED_POLL_RETRY_MS - 1);
    expect(state.getJobCounts).toHaveBeenCalledTimes(1);
    await after(1);
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);
    await after(FAILED_POLL_RETRY_MS * 2);
    expect(state.getJobCounts).toHaveBeenCalledTimes(3);
    await after(FAILED_POLL_RETRY_MS * 4);
    expect(state.getJobCounts).toHaveBeenCalledTimes(4);
    await after(RUNNING_JOBS_POLL_MS - 1);
    expect(state.getJobCounts).toHaveBeenCalledTimes(4);
    await after(1);
    expect(state.getJobCounts).toHaveBeenCalledTimes(5);

    // Once the server answers, the retry starts from 2 s again next time.
    state.getJobCounts.mockResolvedValue({ running: 0, queued: 0 });
    await after(RUNNING_JOBS_POLL_MS);
    expect(state.getJobCounts).toHaveBeenCalledTimes(6);
    state.getJobCounts.mockRejectedValue(new TypeError("Failed to fetch"));
    await after(RUNNING_JOBS_POLL_MS);
    expect(state.getJobCounts).toHaveBeenCalledTimes(7);
    await after(FAILED_POLL_RETRY_MS);
    expect(state.getJobCounts).toHaveBeenCalledTimes(8);
  });

  it("counts on the rail what its dot stands for, and names both", async () => {
    state.running = 2;
    state.queued = 5;
    render(<AppShell>page</AppShell>);
    await flush();
    const links = within(sidebar()).getAllByRole("link", {
      name: "2 running · 5 queued",
    });
    // The expanded pill says both; the rail's compact link shows 2 beside the running dot.
    const rail = links.find((link) => link.className.includes("min-w-7"));
    expect(rail?.textContent).toBe("2");

    cleanup();
    state.running = 0;
    render(<AppShell>page</AppShell>);
    await flush();
    const queued = within(sidebar())
      .getAllByRole("link", { name: "5 queued" })
      .find((link) => link.className.includes("min-w-7"));
    expect(queued?.textContent).toBe("5");
  });

  it("stops polling while the page is hidden", async () => {
    vi.useFakeTimers();
    render(<AppShell>page</AppShell>);
    await flush();
    expect(state.getJobCounts).toHaveBeenCalledTimes(1);

    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(RUNNING_JOBS_POLL_MS * 3);
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(state.getJobCounts).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });
});

describe("top bar", () => {
  it("is clear at the top of the page, so backdrops reach the window's edge, and fills once scrolled", async () => {
    render(<AppShell>page</AppShell>);
    await flush();
    const banner = screen.getByRole("banner");
    expect(banner.dataset.scrolled).toBe("false");
    expect(banner.className).toContain("bg-transparent");
    // From 768px it's only as tall as what it shows (no empty band over a page).
    expect(banner.className).toContain("md:h-auto");

    Object.defineProperty(window, "scrollY", {
      value: 120,
      configurable: true,
    });
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(banner.dataset.scrolled).toBe("true");
    expect(banner.className).toContain("bg-surface-canvas/90");
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  });

  it("shows the mock-data chip in mock mode and page breadcrumbs", async () => {
    render(
      <AppShell>
        <TopBarTitle>
          <Breadcrumbs
            items={[
              { label: "Library", href: "/library" },
              {
                label: "Synthetic stream 1",
                icon: <span data-testid="thumb" />,
              },
            ]}
          />
        </TopBarTitle>
      </AppShell>,
    );
    await flush();
    const banner = screen.getByRole("banner");
    // A quiet status, not a control: no Tab stop. Screen readers read what it means with it.
    const status = within(banner).getByTestId("mock-data-status");
    expect(status.querySelector("[tabindex]")).toBeNull();
    expect(status.getAttribute("tabindex")).toBeNull();
    expect(status.textContent).toMatch(/Mock data\. No server/);
    const crumbs = within(banner).getByRole("navigation", {
      name: "Breadcrumb",
    });
    expect(
      within(crumbs)
        .getByRole("link", { name: "Library" })
        .getAttribute("href"),
    ).toBe("/library");
    expect(
      within(crumbs)
        .getByText("Synthetic stream 1")
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(within(crumbs).getByTestId("thumb")).toBeTruthy();
  });

  it("names a mock server differently from browser mock mode", async () => {
    state.mockMode = false;
    state.getHealth.mockResolvedValue({ job_runner: "mock" });
    state.getPreflight.mockResolvedValue({ status: "ok", checks: [] });
    render(<AppShell>page</AppShell>);
    await flush();
    expect(
      within(screen.getByRole("banner")).getByTestId("mock-data-status")
        .textContent,
    ).toMatch(/--jobs mock/);
  });

  it("hides the chip for a server running real analyses", async () => {
    state.mockMode = false;
    state.getHealth.mockResolvedValue({ job_runner: "pipeline" });
    state.getPreflight.mockResolvedValue({ status: "ok", checks: [] });
    render(<AppShell>page</AppShell>);
    await flush();
    expect(state.getHealth).toHaveBeenCalledOnce();
    expect(screen.queryByText("Mock data")).toBeNull();
  });

  it("opens the navigation drawer on mobile and closes it with Escape", async () => {
    render(<AppShell>page</AppShell>);
    await flush();
    const open = screen.getByRole("button", { name: "Open navigation" });
    expect(open.getAttribute("aria-expanded")).toBe("false");
    open.focus();
    fireEvent.click(open);

    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    expect(open.getAttribute("aria-expanded")).toBe("true");
    expect(open.getAttribute("aria-controls")).toBe(drawer.id);
    expect(drawer.contains(document.activeElement)).toBe(true);
    // The drawer always shows labels and has the same links.
    expect(
      within(drawer)
        .getByRole("link", { name: /^Channels$/ })
        .getAttribute("href"),
    ).toBe("/channels");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
    expect(document.activeElement).toBe(open);

    // Following a link closes it too.
    fireEvent.click(open);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Navigation" })).getByRole(
        "link",
        { name: /^Library$/ },
      ),
    );
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
  });
});

describe("focus top bar", () => {
  it("has a back arrow, the title and the page's action", async () => {
    render(
      <FocusTopBar
        back={{ href: "/jobs/job_1/results", label: "Back to results" }}
        title="Clutch 1v4"
        actions={<button type="button">Export</button>}
      />,
    );
    await flush();
    expect(
      screen
        .getByRole("link", { name: "Back to results" })
        .getAttribute("href"),
    ).toBe("/jobs/job_1/results");
    expect(screen.getByText("Clutch 1v4")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
  });

  it("shrinks the mock-data chip to a dot on phones", async () => {
    render(
      <FocusTopBar back={{ href: "/", label: "Back" }} title="Synthetic" />,
    );
    await flush();
    const status = screen.getByTestId("mock-data-status");
    // The chip shows from 640px; below it, a dot. Both are hidden from screen readers, which
    // read the full text.
    const chip = within(status).getByTestId("mock-data-chip");
    expect(chip.className).toContain("hidden sm:inline-flex");
    const dot = status.querySelector(".sm\\:hidden");
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    expect(status.querySelector(".sr-only")?.textContent).toMatch(/Mock data/);
  });
});
