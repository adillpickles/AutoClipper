// @vitest-environment jsdom

import { act, cleanup } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DesktopConfigGuard } from "@/components/shell/desktop-config-guard";
import {
  DESKTOP_CONFIG_MISSING_MESSAGE,
  isDesktopConfigMissing,
  isMockMode,
} from "@/lib/api/client";

describe("DesktopConfigGuard hydration", () => {
  const originalDesktop = process.env.NEXT_PUBLIC_DESKTOP_APP;
  const originalOrigin = process.env.NEXT_PUBLIC_API_ORIGIN;
  const originalMode = process.env.NEXT_PUBLIC_API_MODE;

  afterEach(() => {
    cleanup();
    delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
    if (originalDesktop === undefined) {
      delete process.env.NEXT_PUBLIC_DESKTOP_APP;
    } else {
      process.env.NEXT_PUBLIC_DESKTOP_APP = originalDesktop;
    }
    if (originalOrigin === undefined) {
      delete process.env.NEXT_PUBLIC_API_ORIGIN;
    } else {
      process.env.NEXT_PUBLIC_API_ORIGIN = originalOrigin;
    }
    if (originalMode === undefined) {
      delete process.env.NEXT_PUBLIC_API_MODE;
    } else {
      process.env.NEXT_PUBLIC_API_MODE = originalMode;
    }
    vi.restoreAllMocks();
  });

  function hydrateGuard() {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const markup = renderToString(<DesktopConfigGuard />);
    const container = document.createElement("div");
    container.innerHTML = markup;
    document.body.appendChild(container);
    let root: ReturnType<typeof hydrateRoot> | null = null;
    act(() => {
      root = hydrateRoot(container, <DesktopConfigGuard />);
    });
    return {
      container,
      consoleError,
      unmount: () => {
        act(() => {
          root?.unmount();
        });
        container.remove();
      },
    };
  }

  it("hydrates cleanly with no error banner in desktop mode when runtime config loaded", () => {
    process.env.NEXT_PUBLIC_DESKTOP_APP = "1";
    delete process.env.NEXT_PUBLIC_API_ORIGIN;
    delete process.env.NEXT_PUBLIC_API_MODE;
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:47301",
      apiMode: "http",
    };

    const { container, consoleError, unmount } = hydrateGuard();
    try {
      expect(consoleError).not.toHaveBeenCalled();
      expect(container.querySelector("[role='alert']")).toBeNull();
      expect(isMockMode()).toBe(false);
      expect(isDesktopConfigMissing()).toBe(false);
    } finally {
      unmount();
    }
  });

  it("hydrates cleanly and shows the startup error banner when desktop config failed to load", () => {
    process.env.NEXT_PUBLIC_DESKTOP_APP = "1";
    delete process.env.NEXT_PUBLIC_API_ORIGIN;
    delete process.env.NEXT_PUBLIC_API_MODE;
    delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;

    const { container, consoleError, unmount } = hydrateGuard();
    try {
      expect(consoleError).not.toHaveBeenCalled();
      const alert = container.querySelector("[role='alert']");
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain(DESKTOP_CONFIG_MISSING_MESSAGE);
      expect(isMockMode()).toBe(false);
      expect(isDesktopConfigMissing()).toBe(true);
    } finally {
      unmount();
    }
  });

  it("hydrates cleanly with no error banner in browser mock mode", () => {
    delete process.env.NEXT_PUBLIC_DESKTOP_APP;
    delete process.env.NEXT_PUBLIC_API_ORIGIN;
    delete process.env.NEXT_PUBLIC_API_MODE;
    delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;

    const { container, consoleError, unmount } = hydrateGuard();
    try {
      expect(consoleError).not.toHaveBeenCalled();
      expect(container.querySelector("[role='alert']")).toBeNull();
      expect(isMockMode()).toBe(true);
      expect(isDesktopConfigMissing()).toBe(false);
    } finally {
      unmount();
    }
  });
});
