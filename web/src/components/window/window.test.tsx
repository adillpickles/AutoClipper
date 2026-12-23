// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_WINDOW_SCRIPT, restoreAppWindow } from "@/lib/app-window";

import { PageScrollbar, thumbPlace } from "./page-scrollbar";
import { WindowControls } from "./window-controls";

const html = document.documentElement;

/** What layout.tsx puts in <head>. */
function runHeadScript() {
  new Function(APP_WINDOW_SCRIPT)();
}

function setUserAgent(value: string) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(value);
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete html.dataset.window;
  delete html.dataset.scrollbars;
  delete (window as { chrome?: unknown }).chrome;
});

describe("the Windows window's buttons", () => {
  it("send the window one word each, without waiting for React", () => {
    const postMessage = vi.fn();
    (window as { chrome?: unknown }).chrome = { webview: { postMessage } };
    runHeadScript();
    // Markup only, as before hydration.
    const { container } = render(<WindowControls />);
    document.body.innerHTML = container.innerHTML;
    const words = ["minimize", "maximize", "close"];
    for (const word of words) {
      // On the picture inside the button, where a press usually lands.
      const picture = document.querySelector(
        `[data-window-button="${word}"] svg`,
      );
      fireEvent.click(picture!);
    }
    expect(postMessage.mock.calls.map(([word]) => word)).toEqual(words);
    document.body.innerHTML = "";
  });

  it("aren't Tab stops and leave the focus where it is", () => {
    runHeadScript();
    render(
      <>
        <input aria-label="Link" />
        <WindowControls />
      </>,
    );
    const button = screen.getByRole("button", { name: "Close" });
    expect(button.tabIndex).toBe(-1);
    // fireEvent returns false when the press was kept from taking the focus.
    expect(fireEvent.mouseDown(button)).toBe(false);
    expect(fireEvent.mouseDown(screen.getByLabelText("Link"))).toBe(true);
  });

  it("do nothing in a browser", () => {
    runHeadScript();
    render(<WindowControls />);
    expect(() =>
      fireEvent.click(screen.getByRole("button", { name: "Close" })),
    ).not.toThrow();
  });
});

describe("the head script", () => {
  it("uses the app's scroll bars, but leaves a Mac and phones theirs", () => {
    setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    runHeadScript();
    expect(html.dataset.scrollbars).toBe("own");
    for (const other of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      "Mozilla/5.0 (Linux; Android 15)",
    ]) {
      delete html.dataset.scrollbars;
      setUserAgent(other);
      runHeadScript();
      expect(html.dataset.scrollbars).toBeUndefined();
    }
  });

  it("keeps the window's kind for a page that lost it", () => {
    html.dataset.window = "windows";
    runHeadScript();
    delete html.dataset.window;
    restoreAppWindow();
    expect(html.dataset.window).toBe("windows");
    expect(html.hasAttribute("data-maximized")).toBe(false);
  });

  it("keeps whether the window is maximized too", () => {
    vi.stubGlobal("autoclipperMaximized", true);
    restoreAppWindow();
    expect(html.hasAttribute("data-maximized")).toBe(true);
    vi.stubGlobal("autoclipperMaximized", false);
    restoreAppWindow();
    expect(html.hasAttribute("data-maximized")).toBe(false);
  });
});

describe("the page's scroll bar", () => {
  it("shows only in the Windows window", () => {
    const { container, unmount } = render(<PageScrollbar />);
    expect(container.innerHTML).toBe("");
    unmount();
    html.dataset.window = "mac";
    const mac = render(<PageScrollbar />);
    expect(mac.container.innerHTML).toBe("");
    mac.unmount();
    html.dataset.window = "windows";
    const windows = render(<PageScrollbar />);
    expect(windows.container.querySelector(".page-scrollbar")).toBeTruthy();
  });

  it("places the thumb by how far the page scrolled", () => {
    const page = { scrollHeight: 2000, viewHeight: 500, track: 400 };
    expect(thumbPlace({ ...page, scrollTop: 0 })).toEqual({
      size: 100,
      offset: 0,
    });
    expect(thumbPlace({ ...page, scrollTop: 750 })?.offset).toBe(150);
    // Past the end (a page that just got shorter) stays inside the track.
    expect(thumbPlace({ ...page, scrollTop: 9000 })?.offset).toBe(300);
    // A very long page keeps a thumb to grab.
    expect(
      thumbPlace({ ...page, scrollHeight: 100_000, scrollTop: 0 })?.size,
    ).toBe(40);
    // Nothing to scroll.
    expect(thumbPlace({ ...page, scrollHeight: 500, scrollTop: 0 })).toBeNull();
  });
});
