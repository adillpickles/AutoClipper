// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { noteAnalysisStarted, useAnalysesStarted } from "./start-session";

describe("start session counter", () => {
  it("starts at the current count and updates after each analysis", () => {
    const { result, unmount } = renderHook(() => useAnalysesStarted());
    const start = result.current;
    expect(Number.isInteger(start)).toBe(true);
    act(() => {
      noteAnalysisStarted();
    });
    expect(result.current).toBe(start + 1);
    act(() => {
      noteAnalysisStarted();
      noteAnalysisStarted();
    });
    expect(result.current).toBe(start + 3);
    unmount();
  });
});
