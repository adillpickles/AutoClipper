// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LINK_FOCUS_EVENT,
  requestLinkFocus,
  takeLinkFocus,
} from "./link-focus";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("link focus requests", () => {
  it("holds a pending request until taken", () => {
    expect(takeLinkFocus()).toBe(false);
    requestLinkFocus();
    requestLinkFocus();
    expect(takeLinkFocus()).toBe(true);
    expect(takeLinkFocus()).toBe(false);
  });

  it("dispatches the focus event on window", () => {
    const listener = vi.fn();
    window.addEventListener(LINK_FOCUS_EVENT, listener);
    requestLinkFocus();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(LINK_FOCUS_EVENT).toBe("autoclipper:focus-link");
    window.removeEventListener(LINK_FOCUS_EVENT, listener);
    takeLinkFocus();
  });

  it("does not throw without a window", () => {
    vi.stubGlobal("window", undefined);
    expect(() => requestLinkFocus()).not.toThrow();
    expect(takeLinkFocus()).toBe(true);
    expect(takeLinkFocus()).toBe(false);
  });
});
