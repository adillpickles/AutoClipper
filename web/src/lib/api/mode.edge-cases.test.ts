// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import {
  apiMode,
  isDesktopConfigMissing,
  isMockMode,
  isSampleMode,
  resolveApiOrigin,
  usesDesktopSession,
} from "./mode";

const savedMode = process.env.NEXT_PUBLIC_API_MODE;
const savedOrigin = process.env.NEXT_PUBLIC_API_ORIGIN;
const savedDesktop = process.env.NEXT_PUBLIC_DESKTOP_APP;

afterEach(() => {
  delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
  for (const [key, value] of [
    ["NEXT_PUBLIC_API_MODE", savedMode],
    ["NEXT_PUBLIC_API_ORIGIN", savedOrigin],
    ["NEXT_PUBLIC_DESKTOP_APP", savedDesktop],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("mode resolution edge cases", () => {
  it("normalizes mode and origin whitespace and case", () => {
    expect(apiMode({ mode: " SAMPLE " })).toBe("sample");
    expect(apiMode({ mode: "MOCK", origin: "http://x" })).toBe("mock");
    expect(apiMode({ mode: "unknown", origin: "  http://x  " })).toBe("http");
    expect(resolveApiOrigin({ mode: "unknown", origin: "  http://x  " })).toBe(
      "http://x",
    );
    expect(apiMode({ mode: "unknown" })).toBe("mock");
    expect(resolveApiOrigin({ mode: "sample", origin: "http://x" })).toBeNull();
  });

  it("detects a desktop build with a missing origin unless mock or sample wins", () => {
    expect(isDesktopConfigMissing({ desktop: true })).toBe(true);
    expect(isDesktopConfigMissing({ mode: "http" })).toBe(true);
    expect(isDesktopConfigMissing({ mode: "http", origin: "http://x" })).toBe(
      false,
    );
    expect(isDesktopConfigMissing({ desktop: true, mode: "mock" })).toBe(false);
    expect(isDesktopConfigMissing({ desktop: true, mode: "sample" })).toBe(
      false,
    );
    process.env.NEXT_PUBLIC_DESKTOP_APP = "1";
    expect(isDesktopConfigMissing()).toBe(true);
    expect(isDesktopConfigMissing({ desktop: false })).toBe(false);
    expect(isMockMode({ desktop: true })).toBe(false);
    expect(isMockMode({ desktop: true, mode: "mock" })).toBe(true);
  });

  it("attaches desktop cookies only for the exact configured origin", () => {
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:47301",
      apiMode: "http",
      desktopSession: true,
    };
    expect(usesDesktopSession()).toBe(true);
    expect(usesDesktopSession({ origin: "http://127.0.0.1:47302" })).toBe(
      false,
    );
    expect(usesDesktopSession({ origin: "http://127.0.0.1:47301" })).toBe(true);
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:47301",
      apiMode: "http",
      desktopSession: false,
    };
    expect(usesDesktopSession()).toBe(false);
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:47301",
      apiMode: "sample",
      desktopSession: true,
    };
    expect(usesDesktopSession()).toBe(false);
    expect(isSampleMode()).toBe(true);
    expect(isMockMode()).toBe(true);
  });
});
