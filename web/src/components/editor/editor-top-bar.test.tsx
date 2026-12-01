// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EditorTopBar } from "./editor-top-bar";

vi.mock("@/components/shell/shell-status", () => ({
  ShellStatus: () => <span data-testid="shell-status" />,
}));

afterEach(cleanup);

describe("EditorTopBar", () => {
  it("gives the title and the actions a taller bar than the shell's", () => {
    render(
      <EditorTopBar
        back={{ href: "/jobs/j1/results", label: "Back to results" }}
        title={<h1>Clip title</h1>}
        actions={
          <>
            <button type="button">Reset</button>
            <button type="button">Export</button>
          </>
        }
      />,
    );
    const bar = screen.getByRole("banner");
    // 56px on a phone, 64px from `sm` up (the shell's focus bar is 48px).
    expect(bar.className).toContain("h-14");
    expect(bar.className).toContain("sm:h-16");
    expect(
      within(bar)
        .getByRole("link", { name: "Back to results" })
        .getAttribute("href"),
    ).toBe("/jobs/j1/results");
    expect(within(bar).getByRole("heading", { level: 1 }).textContent).toBe(
      "Clip title",
    );
    const reset = within(bar).getByRole("button", { name: "Reset" });
    const actions = reset.parentElement as HTMLElement;
    expect(actions.className).toContain("gap-2");
    expect(
      within(actions).getByRole("button", { name: "Export" }),
    ).toBeTruthy();
    expect(within(bar).getByTestId("shell-status")).toBeTruthy();
  });
});
