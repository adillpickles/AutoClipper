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

  it("doesn't say Rendering when the clips left are idle, failed or unavailable", () => {
    // A highlights-only job: three clips nobody asked to render yet.
    toolbar({ ready: 0, rendering: 0 });
    const count = screen.getByTestId("results-count").textContent;
    expect(count).toContain("0 ready");
    expect(count).not.toContain("Rendering");
  });
});
