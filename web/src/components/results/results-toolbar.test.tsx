// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ResultsToolbar } from "@/components/results/results-toolbar";

function toolbar(props: {
  ready: number;
  rendering: number;
  rankedByModel?: boolean;
  ratingFollowsRank?: boolean;
}) {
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

  it("explains the ranking: the model's rating follows the rank, the rules' score may not", () => {
    const tipText = () => {
      fireEvent.click(
        screen.getByRole("button", { name: "How clips are ranked" }),
      );
      return document.body.textContent ?? "";
    };
    toolbar({
      ready: 3,
      rendering: 0,
      rankedByModel: true,
      ratingFollowsRank: true,
    });
    let text = tipText();
    expect(text).toContain("The ring is the model's overall rating (0–100)");
    expect(text).toContain("so it follows the rank");
    expect(text).not.toContain("a lower clip can score higher");
    cleanup();

    toolbar({ ready: 3, rendering: 0 });
    text = tipText();
    expect(text).toContain(
      "The rank comes from how much chat and audio spiked",
    );
    expect(text).toContain("a lower clip can score higher");
    cleanup();

    // Ranked by the model, but its rating wasn't recorded (a flat stream): the score's wording.
    toolbar({ ready: 3, rendering: 0, rankedByModel: true });
    text = tipText();
    expect(text).toContain("A model trained on the moments viewers clip");
    expect(text).toContain("a lower clip can score higher");
  });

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

  it("shows the highlights video queued, rendering with its share, or failed (#352)", () => {
    const states = [
      [{ kind: "queued" }, "queued", "Queued"],
      [{ kind: "rendering", percent: 42 }, "rendering", "42%"],
      [{ kind: "rendering", percent: null }, "rendering", "Rendering"],
      [{ kind: "failed" }, "failed", "Failed"],
    ] as const;
    for (const [status, state, text] of states) {
      cleanup();
      render(
        <ResultsToolbar
          jobId="job_1"
          view="grid"
          onViewChange={() => undefined}
          shown={3}
          ready={3}
          rendering={0}
          notes={[]}
          highlights={status}
          onOpenHighlights={() => undefined}
        />,
      );
      const mark = screen.getByTestId("highlights-status");
      expect(mark.getAttribute("data-state")).toBe(state);
      expect(mark.textContent).toContain(text);
      expect(
        screen.getByRole("button", { name: "Highlights video" }),
      ).toBeTruthy();
    }
  });

  it("doesn't say Rendering when the clips left are idle, failed or unavailable", () => {
    // A highlights-only job: three clips nobody asked to render yet.
    toolbar({ ready: 0, rendering: 0 });
    const count = screen.getByTestId("results-count").textContent;
    expect(count).toContain("0 ready");
    expect(count).not.toContain("Rendering");
  });
});
