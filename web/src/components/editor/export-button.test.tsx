// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { Export } from "@/lib/api/types";

import { ExportButton } from "./export-button";

afterEach(cleanup);

function rendering(state: Export["state"], fraction: number | null): Export {
  return {
    state,
    progress:
      fraction === null
        ? null
        : {
            stage: "rendering",
            stage_index: 3,
            stage_count: 3,
            stage_fraction: null,
            message: "Rendering clip",
            overall_fraction: fraction,
          },
  } as Export;
}

describe("ExportButton", () => {
  it("is a full-size pill, compact on a phone", () => {
    render(
      <ExportButton rendering={null} disabled={false} onExport={() => {}} />,
    );
    const button = screen.getByRole("button", { name: "Export" });
    expect(button.className).toContain("h-10");
    expect(button.className).toContain("sm:min-w-32");
    expect(button.className).toContain("max-sm:px-4");
  });

  it("shows only the percentage on a phone while it renders, and says it in full", () => {
    render(
      <ExportButton
        rendering={rendering("running", 0.88)}
        disabled={false}
        onExport={() => {}}
      />,
    );
    const progress = screen.getByRole("progressbar", {
      name: "Exporting the clip",
    });
    expect(progress.getAttribute("aria-valuetext")).toBe("Exporting 88%");
    expect(progress.textContent).toBe("Exporting 88%");
    // "Exporting " is hidden below `sm`, leaving "88%".
    const word = progress.querySelector(".max-sm\\:hidden");
    expect(word?.textContent).toBe("Exporting ");
    expect(
      screen.getByRole("button", { name: "Exporting 88%" }).className,
    ).toContain("sm:min-w-32");
  });

  it("says Queued while the render waits", () => {
    render(
      <ExportButton
        rendering={rendering("queued", null)}
        disabled={false}
        onExport={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Export queued" })).toBeTruthy();
    expect(screen.getByTestId("export-progress").textContent).toBe("Queued");
  });
});
