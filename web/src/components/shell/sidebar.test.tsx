// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Sidebar, SidebarContent } from "@/components/shell/sidebar";
import { SIDEBAR_STORAGE_KEY } from "@/components/shell/sidebar-state";
import { LINK_FOCUS_EVENT, takeLinkFocus } from "@/lib/link-focus";

const state = vi.hoisted(() => ({ pathname: "/" as string | null }));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
}));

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

// The running-jobs indicator has its own coverage through the shell; here it is a
// stand-in that reports the mode the sidebar asks for and forwards navigation.
vi.mock("@/components/shell/running-jobs", () => ({
  RunningJobsIndicator: ({
    mode,
    onNavigate,
  }: {
    mode: string;
    onNavigate?: () => void;
  }) => (
    <a
      href="/library?state=running"
      data-testid="running-jobs"
      data-mode={mode}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        onNavigate?.();
        event.preventDefault();
      }}
    >
      Running jobs
    </a>
  ),
}));

function navLink(name: string): HTMLElement {
  return screen.getByRole("link", { name: new RegExp(`^${name}$`) });
}

beforeEach(() => {
  state.pathname = "/";
  localStorage.clear();
  document.documentElement.dataset.sidebar = "collapsed";
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Sidebar", () => {
  it("is the labelled primary nav the toggle controls", () => {
    render(<Sidebar />);
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.id).toBe("app-sidebar");

    const toggle = within(nav).getByRole("button", { name: "Expand sidebar" });
    expect(toggle.getAttribute("aria-controls")).toBe("app-sidebar");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.documentElement.dataset.sidebar).toBe("expanded");
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe("expanded");
  });

  it("marks exactly the item for the current path, with trailing slashes normalized", () => {
    const cases: Array<[string, string]> = [
      ["/", "Home"],
      ["/channels", "Channels"],
      ["/channels/", "Channels"],
      ["/library", "Library"],
      ["/settings", "Settings"],
      ["/settings/profiles", "Settings"],
    ];
    for (const [pathname, expected] of cases) {
      state.pathname = pathname;
      const { unmount } = render(<SidebarContent mode="drawer" />);
      for (const name of ["Home", "Channels", "Library", "Settings"]) {
        expect(
          navLink(name).getAttribute("aria-current"),
          `${pathname} -> ${name}`,
        ).toBe(name === expected ? "page" : null);
      }
      unmount();
    }
  });

  it("marks nothing on an unknown path and Home when the pathname is missing", () => {
    state.pathname = "/nope";
    const first = render(<SidebarContent mode="drawer" />);
    for (const name of ["Home", "Channels", "Library", "Settings"]) {
      expect(navLink(name).getAttribute("aria-current")).toBeNull();
    }
    first.unmount();

    state.pathname = null;
    render(<SidebarContent mode="drawer" />);
    expect(navLink("Home").getAttribute("aria-current")).toBe("page");
  });
});

describe("SidebarContent modes", () => {
  it("shows labels and one New pill in the drawer, with no collapse toggle", () => {
    render(<SidebarContent mode="drawer" />);
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();

    const home = navLink("Home");
    expect(home.textContent).toContain("Home");
    const label = within(home).getByText("Home");
    expect(label.className).not.toContain("sr-only");

    const news = screen.getAllByRole("link", { name: "New analysis" });
    expect(news).toHaveLength(1);
    expect(news[0].textContent).toContain("New");
    expect(screen.getByTestId("running-jobs").dataset.mode).toBe("full");
  });

  it("renders both rail New variants and asks the indicator for its auto mode", () => {
    render(<SidebarContent mode="rail" />);
    const news = screen.getAllByRole("link", { name: "New analysis" });
    expect(news).toHaveLength(2);
    expect(news.every((a) => a.getAttribute("href") === "/")).toBe(true);
    // One is the icon-only rail button, the other carries the "New" label.
    expect(news.map((a) => a.textContent)).toContain("New");
    expect(screen.getByTestId("running-jobs").dataset.mode).toBe("auto");

    const logo = screen.getByRole("link", { name: "AutoClipper home" });
    expect(logo.getAttribute("href")).toBe("/");
    expect(logo.className).toContain("sidebar-expanded:inline-flex");
  });
});

describe("SidebarContent navigation", () => {
  it("calls onNavigate for every drawer link, the logo, New and the indicator", () => {
    const onNavigate = vi.fn();
    render(<SidebarContent mode="drawer" onNavigate={onNavigate} />);

    for (const name of ["Home", "Channels", "Library", "Settings"]) {
      fireEvent.click(navLink(name));
      expect(onNavigate).toHaveBeenCalledTimes(1);
      onNavigate.mockClear();
    }

    fireEvent.click(screen.getByRole("link", { name: "AutoClipper home" }));
    expect(onNavigate).toHaveBeenCalledOnce();
    onNavigate.mockClear();

    fireEvent.click(screen.getByTestId("running-jobs"));
    expect(onNavigate).toHaveBeenCalledOnce();
    onNavigate.mockClear();

    // New also asks the start page to focus its link box.
    const focusAsked = vi.fn();
    window.addEventListener(LINK_FOCUS_EVENT, focusAsked);
    fireEvent.click(screen.getByRole("link", { name: "New analysis" }));
    window.removeEventListener(LINK_FOCUS_EVENT, focusAsked);
    expect(focusAsked).toHaveBeenCalledOnce();
    expect(takeLinkFocus()).toBe(true);
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("calls onNavigate for rail links without needing it for the toggle", () => {
    const onNavigate = vi.fn();
    render(<SidebarContent mode="rail" onNavigate={onNavigate} />);

    fireEvent.click(navLink("Library"));
    expect(onNavigate).toHaveBeenCalledOnce();
    onNavigate.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.sidebar).toBe("expanded");
  });
});
