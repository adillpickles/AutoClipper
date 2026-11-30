// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SkipLink } from "@/components/ui/skip-link";

import { MAIN_CONTENT_ID, MainContent } from "./main-content";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Pages({ shown, visited }: { shown: "a" | "b"; visited: boolean }) {
  // How Next keeps pages: a page that was shown stays mounted in a hidden <Activity> when
  // another one shows (a page is never mounted hidden first).
  return (
    <>
      <Activity mode={shown === "a" ? "visible" : "hidden"}>
        <MainContent>A</MainContent>
      </Activity>
      {visited && (
        <Activity mode={shown === "b" ? "visible" : "hidden"}>
          <MainContent>B</MainContent>
        </Activity>
      )}
    </>
  );
}

describe("MainContent", () => {
  it("is the skip link's target only while its page shows", () => {
    const { rerender } = render(<Pages shown="a" visited={false} />);
    expect(document.querySelectorAll(`#${MAIN_CONTENT_ID}`)).toHaveLength(1);
    expect(document.getElementById(MAIN_CONTENT_ID)?.textContent).toBe("A");

    rerender(<Pages shown="b" visited />);
    expect(document.querySelectorAll(`#${MAIN_CONTENT_ID}`)).toHaveLength(1);
    expect(document.getElementById(MAIN_CONTENT_ID)?.textContent).toBe("B");

    // Back: the kept page takes the id again.
    rerender(<Pages shown="a" visited />);
    expect(document.querySelectorAll(`#${MAIN_CONTENT_ID}`)).toHaveLength(1);
    expect(document.getElementById(MAIN_CONTENT_ID)?.textContent).toBe("A");
  });

  it("takes focus without an outline of its own", () => {
    render(<MainContent className="flex">x</MainContent>);
    const main = screen.getByRole("main");
    expect(main.getAttribute("tabindex")).toBe("-1");
    expect(main.className).toContain("focus:outline-none");
    expect(main.className).toContain("flex");
  });
});

describe("SkipLink", () => {
  it("focuses the main content on screen when an older page still has the id", () => {
    render(
      <>
        <SkipLink />
        <main id="main-content" data-testid="hidden" />
        <main id="main-content" data-testid="shown" />
      </>,
    );
    const hidden = screen.getByTestId("hidden");
    const shown = screen.getByTestId("shown");
    // jsdom has no layout: only the shown one has boxes.
    vi.spyOn(shown, "getClientRects").mockReturnValue([
      new DOMRect(0, 0, 10, 10),
    ] as unknown as DOMRectList);
    vi.spyOn(hidden, "getClientRects").mockReturnValue(
      [] as unknown as DOMRectList,
    );
    fireEvent.click(screen.getByRole("link", { name: "Skip to main content" }));
    expect(document.activeElement).toBe(shown);
  });
});
