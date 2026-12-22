// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  activeDialogOverlayHost,
  activeDialogPanel,
  Dialog,
  DialogHeader,
  focusableWithin,
  subscribeActiveDialog,
} from "@/components/ui/dialog";

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
});

function Harness({
  onClose,
  children,
  describedBy,
}: {
  onClose: () => void;
  children: React.ReactNode;
  describedBy?: string;
}) {
  return (
    <Dialog labelledBy="dlg-title" describedBy={describedBy} onClose={onClose}>
      <h2 id="dlg-title">Title</h2>
      {describedBy && <p id={describedBy}>Description text</p>}
      {children}
    </Dialog>
  );
}

describe("Dialog semantics and header", () => {
  it("wires aria-labelledby and aria-describedby, and omits the latter when absent", () => {
    const { rerender } = render(
      <Harness onClose={() => undefined} describedBy="dlg-desc">
        <button type="button">Inside</button>
      </Harness>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("dlg-title");
    expect(dialog.getAttribute("aria-describedby")).toBe("dlg-desc");
    expect(dialog.tabIndex).toBe(-1);
    // The overlay host for portaled overlays is inside the modal.
    expect(dialog.querySelector("[data-dialog-overlay-host]")).toBeTruthy();

    rerender(
      <Harness onClose={() => undefined}>
        <button type="button">Inside</button>
      </Harness>,
    );
    expect(
      screen.getByRole("dialog").getAttribute("aria-describedby"),
    ).toBeNull();
  });

  it("does not close when the scrim is clicked", () => {
    const onClose = vi.fn();
    render(
      <Harness onClose={onClose}>
        <button type="button">Inside</button>
      </Harness>,
    );
    const dialog = screen.getByRole("dialog");
    const scrim = dialog.firstElementChild as HTMLElement;
    expect(scrim.getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(scrim);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBe(dialog);
  });

  it("applies the bare and media variants and the lg size to the panel and scrim", () => {
    render(
      <>
        <Dialog
          labelledBy="t"
          onClose={() => undefined}
          variant="bare"
          size="lg"
        >
          <h2 id="t">Bare</h2>
        </Dialog>
      </>,
    );
    let dialog = screen.getByRole("dialog");
    expect(dialog.firstElementChild?.className).toContain("bg-scrim-strong");
    expect(dialog.children[1].className).toContain("sm:max-w-2xl");
    cleanup();

    render(
      <Dialog labelledBy="t" onClose={() => undefined} variant="media">
        <h2 id="t">Media</h2>
      </Dialog>,
    );
    dialog = screen.getByRole("dialog");
    expect(dialog.firstElementChild?.className).toContain("bg-scrim-strong");
    expect(dialog.children[1].className).toContain("lg:h-auto");
    cleanup();

    const panelRender = render(
      <Dialog labelledBy="t" onClose={() => undefined}>
        <h2 id="t">Panel</h2>
      </Dialog>,
    );
    dialog = screen.getByRole("dialog");
    expect(dialog.children[1].className).toContain("sm:max-w-lg");
    expect(dialog.children[1].className).not.toContain("sm:max-w-2xl");
    panelRender.rerender(
      <Dialog labelledBy="t" onClose={() => undefined} size="lg">
        <h2 id="t">Panel</h2>
      </Dialog>,
    );
    expect(screen.getByRole("dialog").children[1].className).toContain(
      "sm:max-w-2xl",
    );
  });

  it("renders the header's description only when given and closes from its button", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <DialogHeader
        titleId="h"
        title="Settings"
        description="Saved automatically."
        descriptionId="h-desc"
        onClose={onClose}
        closeLabel="Dismiss settings"
      />,
    );
    const heading = screen.getByRole("heading", { name: "Settings" });
    expect(heading.id).toBe("h");
    expect(document.getElementById("h-desc")?.textContent).toBe(
      "Saved automatically.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss settings" }));
    expect(onClose).toHaveBeenCalledOnce();

    rerender(<DialogHeader titleId="h" title="Settings" onClose={onClose} />);
    expect(screen.queryByText("Saved automatically.")).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});

describe("Dialog focus", () => {
  function InitialFocusHarness() {
    const inputRef = useRef<HTMLInputElement | null>(null);
    return (
      <Dialog labelledBy="t" onClose={() => undefined} initialFocus={inputRef}>
        <h2 id="t">Title</h2>
        <button type="button">First button</button>
        <input ref={inputRef} aria-label="Named field" />
      </Dialog>
    );
  }

  it("focuses the initialFocus element instead of the modal root", () => {
    render(<InitialFocusHarness />);
    expect(document.activeElement).toBe(screen.getByLabelText("Named field"));
  });

  it("tabs from the modal root to the first control, and Shift+Tab to the last", () => {
    render(
      <Harness onClose={() => undefined}>
        <button type="button">Alpha</button>
        <button type="button">Beta</button>
      </Harness>,
    );
    const dialog = screen.getByRole("dialog");
    const alpha = screen.getByRole("button", { name: "Alpha" });
    const beta = screen.getByRole("button", { name: "Beta" });

    dialog.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(alpha);

    dialog.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(beta);
  });

  it("tabs from a focused container inside the dialog into its first control", () => {
    render(
      <Harness onClose={() => undefined}>
        <button type="button">Before</button>
        <div tabIndex={-1} aria-label="Card">
          <button type="button">Inside one</button>
          <button type="button">Inside two</button>
        </div>
        <button type="button">After</button>
      </Harness>,
    );
    const card = screen.getByLabelText("Card");
    const before = screen.getByRole("button", { name: "Before" });
    const insideOne = screen.getByRole("button", { name: "Inside one" });

    card.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(insideOne);

    card.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(before);
  });

  it("keeps focus on the modal when it has no focusable controls", () => {
    render(
      <Harness onClose={() => undefined}>
        <p>Nothing to tab to.</p>
      </Harness>,
    );
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(dialog);
  });

  it("ignores an Escape that was already handled, and uses the latest onClose", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = render(
      <Harness onClose={first}>
        <button type="button">Inside</button>
      </Harness>,
    );
    rerender(
      <Harness onClose={latest}>
        <button type="button">Inside</button>
      </Harness>,
    );

    const handled = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(first).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(first).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
  });

  it("does not refocus an opener that was removed while the dialog was open", () => {
    const opener = document.createElement("button");
    opener.type = "button";
    opener.textContent = "Opener";
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(
      <Harness onClose={() => undefined}>
        <button type="button">Inside</button>
      </Harness>,
    );
    opener.remove();
    unmount();
    expect(document.activeElement).not.toBe(opener);
    expect(document.activeElement).toBe(document.body);
  });

  it("lets focus stay in a floating panel portaled outside the dialog", () => {
    render(
      <div>
        <Harness onClose={() => undefined}>
          <button type="button">Inside</button>
        </Harness>
        <div data-floating-panel="">
          <button type="button">Menu item</button>
        </div>
      </div>,
    );
    const item = screen.getByRole("button", { name: "Menu item" });
    item.focus();
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(item);
  });
});

describe("stacked dialogs", () => {
  it("answers Escape and reports the top panel only for the topmost dialog", () => {
    const bottomClose = vi.fn();
    const topClose = vi.fn();
    const listener = vi.fn();
    const unsubscribe = subscribeActiveDialog(listener);

    const { rerender } = render(
      <>
        <Dialog labelledBy="b" onClose={bottomClose}>
          <h2 id="b">Bottom</h2>
          <button type="button">Bottom button</button>
        </Dialog>
        <Dialog labelledBy="t" onClose={topClose}>
          <h2 id="t">Top</h2>
          <button type="button">Top button</button>
        </Dialog>
      </>,
    );

    const dialogs = screen.getAllByRole("dialog");
    const topPanel = activeDialogPanel();
    expect(topPanel).toBeTruthy();
    expect(dialogs[1].contains(topPanel)).toBe(true);
    expect(dialogs[0].contains(topPanel)).toBe(false);
    expect(activeDialogOverlayHost()).toBeTruthy();
    expect(dialogs[1].contains(activeDialogOverlayHost())).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
    expect(listener).toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(topClose).toHaveBeenCalledOnce();
    expect(bottomClose).not.toHaveBeenCalled();

    // Closing the top one leaves the bottom's trap (and the scroll lock) in place.
    rerender(
      <Dialog labelledBy="b" onClose={bottomClose}>
        <h2 id="b">Bottom</h2>
        <button type="button">Bottom button</button>
      </Dialog>,
    );
    expect(activeDialogPanel()).not.toBe(topPanel);
    expect(screen.getByRole("dialog").contains(activeDialogPanel())).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");

    const calls = listener.mock.calls.length;
    unsubscribe();
    cleanup();
    expect(listener.mock.calls.length).toBe(calls);
    expect(activeDialogPanel()).toBeNull();
    expect(activeDialogOverlayHost()).toBeNull();
    expect(document.body.style.overflow).toBe("");
  });
});

describe("focusableWithin", () => {
  it("includes form controls and media with controls, in DOM order", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <a>no href</a>
      <select aria-label="s"><option>one</option></select>
      <textarea aria-label="t"></textarea>
      <input aria-label="i" />
      <audio controls aria-label="a"></audio>
      <input type="hidden" aria-label="h" />
      <button type="button" disabled>off</button>
    `;
    expect(
      focusableWithin(root).map(
        (el) => el.getAttribute("aria-label") ?? el.textContent,
      ),
    ).toEqual(["s", "t", "i", "a"]);
  });
});
