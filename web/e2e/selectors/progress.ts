import type { Page } from "@playwright/test";

/** A job's results page while its analysis is queued, running or stopped (#307). */
export function progressPage(page: Page) {
  const main = page.getByRole("main");
  const steps = main.getByRole("list", { name: /^analysis steps$/i });
  return {
    steps,
    /** A step by its label, e.g. `/^audio/i` (each item starts with its label). */
    step: (label: RegExp) =>
      steps.getByRole("listitem").filter({ hasText: label }),
    current: steps.locator('[aria-current="step"]'),
    /** "About 4 min left", "Less than a minute left". */
    estimate: main.getByText(/^(about .+|less than a minute) left$/i),
    /** "Queued · 2nd in line" (the announcer says it too, so not by text alone). */
    queue: main.getByTestId("job-step").filter({ hasText: /^queued\b/i }),
    /** The polite live region that announces step changes. */
    announcer: main.getByTestId("progress-announcer"),
    /** The current step drawn on the thumbnail (`data-step`, `data-animated`). */
    scene: main.getByTestId("stage-scene"),
    title: main.getByRole("heading", { level: 1 }),
    failure: main.getByRole("heading", { name: /the analysis stopped/i }),
  };
}
