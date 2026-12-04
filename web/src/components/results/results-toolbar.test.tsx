// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ResultsToolbar } from "@/components/results/results-toolbar";

function toolbar(props: { ready: number; rendering: number }) {
  return render(
    <ResultsToolbar
      jobId="job_1"
      view="grid"
      onViewChange={() => undefined}
      shown={3}
      notes={[]}
      onOpenHighlights={() => undefined}
      {...props}
    />,
  );
}

describe("ResultsToolbar", () => {
  afterEach(cleanup);

  it("says Rendering only while a clip is on its way", () => {
    toolbar({ ready: 1, rendering: 2 });
    expect(screen.getByTestId("results-count").textContent).toContain(
      "Rendering",
    );
  });

  it("marks a finished highlights video on its button, keeping the button's name", () => {
    const { rerender } = toolbar({ ready: 3, rendering: 0 });
    expect(screen.queryByTestId("highlights-ready")).toBeNull();
    rerender(
      <ResultsToolbar
        jobId="job_1"
        view="grid"
        onViewChange={() => undefined}
        shown={3}
        ready={3}
        rendering={0}
        notes={[]}
        highlightsReadyS={437}
        onOpenHighlights={() => undefined}
      />,
    );
    expect(screen.getByTestId("highlights-ready").textContent).toBe("7:17");
    expect(
      screen.getByRole("button", { name: "Highlights video" }),
    ).toBeTruthy();
  });

  it("doesn't say Rendering when the clips left are idle, failed or unavailable", () => {
    // A highlights-only job: three clips nobody asked to render yet.
    toolbar({ ready: 0, rendering: 0 });
    const count = screen.getByTestId("results-count").textContent;
    expect(count).toContain("0 ready");
    expect(count).not.toContain("Rendering");
  });
});
