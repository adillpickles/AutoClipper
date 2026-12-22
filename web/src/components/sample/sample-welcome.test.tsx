// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildSampleTourSteps, jobIdOf, WATCH_MS } from "./sample-tour";
import { SampleTourBanner, SampleWelcome } from "./sample-welcome";

afterEach(cleanup);

describe("SampleWelcome", () => {
  it("asks in one short line, with Take the tour ready to press", () => {
    const onTake = vi.fn();
    const onLater = vi.fn();
    render(<SampleWelcome onTake={onTake} onLater={onLater} />);
    const card = screen.getByRole("dialog", { name: /quick tour/i });
    const line = card.querySelector("p")!.textContent!.trim();
    expect(line.split(/\s+/).length).toBeLessThanOrEqual(15);
    const take = screen.getByRole("button", { name: "Take the tour" });
    expect(document.activeElement).toBe(take);
    fireEvent.click(take);
    expect(onTake).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Maybe later" }));
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it("takes Esc as Maybe later", () => {
    const onLater = vi.fn();
    render(<SampleWelcome onTake={() => {}} onLater={onLater} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Take the tour" }), {
      key: "Escape",
    });
    expect(onLater).toHaveBeenCalledTimes(1);
  });
});

describe("SampleTourBanner", () => {
  it("starts the tour or closes for good", () => {
    const onTake = vi.fn();
    const onDismiss = vi.fn();
    render(<SampleTourBanner onTake={onTake} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "Take the tour" }));
    expect(onTake).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe("the sample tour's watch pause", () => {
  it("lets the clip play two seconds, still lit, before the next step's text", () => {
    expect(WATCH_MS).toBe(2000);
    const play = buildSampleTourSteps("c004", 2).find(
      (step) => step.id === "play",
    );
    expect(play?.restAfter?.ms).toBe(2000);
    expect(play?.restAfter?.keepSpotlight).toBe(true);
  });
});

describe("jobIdOf", () => {
  it("decodes valid IDs and ignores malformed percent-encoding", () => {
    expect(jobIdOf("/jobs/job%201/results")).toBe("job 1");
    expect(jobIdOf("/jobs/%E0%A4%A/results")).toBeNull();
  });
});
