// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/shell/app-shell";
import { FocusTopBar } from "@/components/shell/focus-shell";
import { PreflightStatus } from "@/components/shell/preflight-status";
import {
  RUNNING_JOBS_HREF,
  RUNNING_JOBS_POLL_MS,
} from "@/components/shell/running-jobs";
import {
  SIDEBAR_INIT_SCRIPT,
  SIDEBAR_STORAGE_KEY,
} from "@/components/shell/sidebar-state";
import { Breadcrumbs, TopBarTitle } from "@/components/shell/top-bar-title";
import type { PreflightReport } from "@/lib/api/types";

const state = vi.hoisted(() => ({
  mockMode: true,
  pathname: "/",
  listJobs: vi.fn(),
  getHealth: vi.fn(),
  getPreflight: vi.fn(),
  getToolSetup: vi.fn(),
  startToolSetup: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/client", () => ({
  isMockMode: () => state.mockMode,
  getApiClient: () => ({
    listJobs: state.listJobs,
    getHealth: state.getHealth,
    getPreflight: state.getPreflight,
    getToolSetup: state.getToolSetup,
    startToolSetup: state.startToolSetup,
  }),
}));

function jobsPage(total: number) {
  return {
    items: [],
    total,
    limit: 1,
    offset: 0,
    has_more: total > 1,
    next_cursor: null,
  };
}

const sidebar = () => screen.getByRole("navigation", { name: "Primary" });

beforeEach(() => {
  state.mockMode = true;
  state.pathname = "/";
  state.listJobs.mockResolvedValue(jobsPage(0));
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
    expect(link("Library").getAttribute("aria-current")).toBe("page");
    expect(link("Home").getAttribute("aria-current")).toBeNull();
    // The New button starts an analysis on the start page.
    expect(
      within(nav)
        .getAllByRole("link", { name: "New analysis" })
        .every((a) => a.getAttribute("href") === "/"),
    ).toBe(true);
    await act(async () => undefined);
  });

  it("marks Library on a job's pages", async () => {
    state.pathname = "/jobs/job_1/results";
    render(<AppShell>page</AppShell>);
    expect(
      within(sidebar())
        .getByRole("link", { name: /^Library$/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    await act(async () => undefined);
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
    await act(async () => undefined);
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

describe("running jobs indicator", () => {
  it("shows the running count, links to running analyses and polls while visible", async () => {
    vi.useFakeTimers();
    state.listJobs.mockResolvedValue(jobsPage(2));
    render(<AppShell>page</AppShell>);
    await act(async () => undefined);

    expect(state.listJobs).toHaveBeenCalledWith({ state: "running", limit: 1 });
    const links = within(sidebar()).getAllByRole("link", { name: "2 running" });
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].getAttribute("href")).toBe(RUNNING_JOBS_HREF);

    state.listJobs.mockResolvedValue(jobsPage(0));
    await act(async () => {
      vi.advanceTimersByTime(RUNNING_JOBS_POLL_MS);
    });
    expect(state.listJobs).toHaveBeenCalledTimes(2);
    expect(
      within(sidebar()).queryByRole("link", { name: /running/ }),
    ).toBeNull();
  });

  it("stops polling while the page is hidden", async () => {
    vi.useFakeTimers();
    render(<AppShell>page</AppShell>);
    await act(async () => undefined);
    expect(state.listJobs).toHaveBeenCalledTimes(1);

    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(RUNNING_JOBS_POLL_MS * 3);
    });
    expect(state.listJobs).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(state.listJobs).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });
});

describe("top bar", () => {
  it("shows the mock-data chip in mock mode and page breadcrumbs", async () => {
    render(
      <AppShell>
        <TopBarTitle>
          <Breadcrumbs
            items={[
              { label: "Library", href: "/library" },
              { label: "Synthetic stream 1" },
            ]}
          />
        </TopBarTitle>
      </AppShell>,
    );
    await act(async () => undefined);
    const banner = screen.getByRole("banner");
    expect(within(banner).getByText("Mock data")).toBeTruthy();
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
  });

  it("asks the server whether it runs mock jobs", async () => {
    state.mockMode = false;
    state.getHealth.mockResolvedValue({ job_runner: "pipeline" });
    state.getPreflight.mockResolvedValue({ status: "ok", checks: [] });
    render(<AppShell>page</AppShell>);
    await act(async () => undefined);
    expect(state.getHealth).toHaveBeenCalledOnce();
    expect(screen.queryByText("Mock data")).toBeNull();
  });

  it("opens the navigation drawer on mobile and closes it with Escape", async () => {
    render(<AppShell>page</AppShell>);
    await act(async () => undefined);
    const open = screen.getByRole("button", { name: "Open navigation" });
    open.focus();
    fireEvent.click(open);

    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(drawer.getAttribute("aria-modal")).toBe("true");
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
    await act(async () => undefined);
    expect(
      screen
        .getByRole("link", { name: "Back to results" })
        .getAttribute("href"),
    ).toBe("/jobs/job_1/results");
    expect(screen.getByText("Clutch 1v4")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export" })).toBeTruthy();
  });
});

const FAILING_REPORT: PreflightReport = {
  status: "fail",
  checks: [
    {
      name: "ffmpeg",
      label: "FFmpeg & FFprobe",
      status: "fail",
      message: "FFmpeg was not found.",
      fix: "Run uv run autoclipper setup-tools",
      source: "path",
    },
    {
      name: "captions",
      label: "Captions extra",
      status: "warn",
      message: "faster-whisper is not installed.",
      fix: null,
      source: null,
    },
  ],
} as unknown as PreflightReport;

describe("setup status", () => {
  beforeEach(() => {
    state.mockMode = false;
  });

  it("shows nothing in browser mock mode or when every check passes", async () => {
    state.mockMode = true;
    const { container, unmount } = render(<PreflightStatus />);
    expect(container.textContent).toBe("");
    expect(state.getPreflight).not.toHaveBeenCalled();
    unmount();

    state.mockMode = false;
    state.getPreflight.mockResolvedValue({ status: "ok", checks: [] });
    render(<PreflightStatus />);
    await act(async () => undefined);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("announces failures and opens the checks and the tool download", async () => {
    state.getPreflight.mockResolvedValue(FAILING_REPORT);
    state.startToolSetup.mockResolvedValue({
      setup: { state: "running", items: [] },
      started: true,
    });
    render(<PreflightStatus />);
    await act(async () => undefined);

    expect(screen.getByRole("alert").textContent).toBe(
      "Setup issues need attention",
    );
    const icon = screen.getByRole("button", {
      name: "Setup: Setup issues need attention",
    });
    fireEvent.click(icon);
    const popover = screen.getByRole("dialog", { name: "Setup status" });
    const items = within(popover).getAllByRole("listitem");
    expect(items[0].textContent).toContain("FFmpeg & FFprobe");
    expect(items[1].textContent).toContain("Captions extra");

    await act(async () => {
      fireEvent.click(
        within(popover).getByRole("button", {
          name: "Download FFmpeg & FFprobe",
        }),
      );
    });
    expect(state.startToolSetup).toHaveBeenCalledWith({ tools: ["ffmpeg"] });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Setup status" })).toBeNull();
  });

  it("is a quiet warning when only optional items are missing", async () => {
    state.getPreflight.mockResolvedValue({
      status: "warn",
      checks: [FAILING_REPORT.checks[1]],
    });
    render(<PreflightStatus />);
    await act(async () => undefined);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "Optional setup items missing",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Setup: Optional setup items missing",
      }),
    );
    expect(
      within(screen.getByRole("dialog", { name: "Setup status" })).queryByRole(
        "button",
        { name: /download/i },
      ),
    ).toBeNull();
  });
});
