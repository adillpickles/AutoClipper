// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Dialog } from "@/components/ui/dialog";
import { placeFloating } from "@/components/ui/floating";
import { IconButton } from "@/components/ui/icon-button";
import { InfoTip } from "@/components/ui/info-tip";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/ui/menu";
import { Popover, usePopoverClose } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("placeFloating", () => {
  const viewport = { width: 1000, height: 800 };
  const anchor = { top: 100, left: 100, width: 40, height: 20 };
  const panel = { width: 200, height: 100 };

  it("places a panel below, aligned to the anchor's start", () => {
    expect(
      placeFloating(anchor, panel, viewport, "bottom", "start", 8),
    ).toEqual({
      top: 128,
      left: 100,
      side: "bottom",
    });
  });

  it("aligns to the end and centers on the right side", () => {
    const wide = { top: 100, left: 500, width: 40, height: 20 };
    expect(placeFloating(wide, panel, viewport, "bottom", "end", 8).left).toBe(
      500 + 40 - 200,
    );
    const right = placeFloating(anchor, panel, viewport, "right", "center", 8);
    expect(right).toEqual({ top: 60, left: 148, side: "right" });
  });

  it("flips to the other side when there isn't room", () => {
    const low = { top: 750, left: 100, width: 40, height: 20 };
    expect(placeFloating(low, panel, viewport, "bottom").side).toBe("top");
  });

  it("keeps the panel inside the viewport", () => {
    const edge = { top: 100, left: 980, width: 10, height: 20 };
    const placed = placeFloating(edge, panel, viewport, "bottom", "start");
    expect(placed.left).toBe(1000 - 8 - 200);
  });
});

describe("Tooltip", () => {
  it("shows on keyboard focus and hides on Escape and blur", () => {
    render(
      <Tooltip content="Download">
        <button type="button">D</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "D" });
    act(() => button.focus());
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(tooltip.textContent).toBe("Download");
    expect(tooltip.dataset.placed).toBe("true");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();

    act(() => button.blur());
    act(() => button.focus());
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    act(() => button.blur());
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("opens after a short hover delay and never when disabled", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Tooltip content="Home" side="right">
        <a href="#home">H</a>
      </Tooltip>,
    );
    fireEvent.mouseEnter(screen.getByRole("link"));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    fireEvent.mouseLeave(screen.getByRole("link"));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();

    rerender(
      <Tooltip content="Home" side="right" disabled>
        <a href="#home">H</a>
      </Tooltip>,
    );
    fireEvent.mouseEnter(screen.getByRole("link"));
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
  });

  it("never shows from touch: not for a tap, nor for the focus that follows one", () => {
    vi.useFakeTimers();
    render(
      <Tooltip content="Share">
        <button type="button">S</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "S" });
    // A tap: the touch, then the browser's emulated mouse events and focus.
    fireEvent.pointerDown(button, { pointerType: "touch" });
    fireEvent.mouseEnter(button);
    act(() => button.focus());
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    // Focus handed back to it later (a menu closing) still shows nothing.
    act(() => button.blur());
    act(() => button.focus());
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();

    // A mouse, or the keyboard, brings it back.
    act(() => button.blur());
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.mouseEnter(button);
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    fireEvent.mouseLeave(button);
    // A pen's tap is a tap too.
    fireEvent.pointerDown(button, { pointerType: "pen" });
    fireEvent.mouseEnter(button);
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    fireEvent.mouseLeave(button);
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => button.focus());
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
  });

  it("describes its trigger when asked", () => {
    render(
      <Tooltip content="Runs on sample data" describe>
        <button type="button">Mock</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "Mock" });
    expect(
      document.getElementById(button.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Runs on sample data");
  });
});

describe("IconButton", () => {
  it("is named by its label, round, and shows the label as a tooltip", () => {
    const onClick = vi.fn();
    render(
      <IconButton label="Share" onClick={onClick}>
        <svg />
      </IconButton>,
    );
    const button = screen.getByRole("button", { name: "Share" });
    expect(button.className).toContain("rounded-pill");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    act(() => button.focus());
    expect(screen.getByRole("tooltip", { hidden: true }).textContent).toBe(
      "Share",
    );
  });
});

function CloseButton() {
  const close = usePopoverClose();
  return (
    <button type="button" onClick={close}>
      Done
    </button>
  );
}

function PopoverHarness() {
  return (
    <div>
      <Popover
        label="Layout picker"
        trigger={(props) => (
          <button type="button" {...props}>
            Layout
          </button>
        )}
      >
        <button type="button">Fill</button>
        <CloseButton />
      </Popover>
      <button type="button">After</button>
    </div>
  );
}

describe("Popover", () => {
  it("opens with focus inside, closes on Escape and gives focus back", () => {
    render(<PopoverHarness />);
    const trigger = screen.getByRole("button", { name: "Layout" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Layout picker" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Fill" }),
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on an outside click, from inside, and when Tab leaves it", () => {
    render(<PopoverHarness />);
    const trigger = screen.getByRole("button", { name: "Layout" });

    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByRole("button", { name: "After" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const done = screen.getByRole("button", { name: "Done" });
    done.focus();
    fireEvent.keyDown(done, { key: "Tab" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The browser's own Tab then moves on from the trigger.
    expect(document.activeElement).toBe(trigger);
  });

  it("InfoTip opens its explanation from an (i) button", () => {
    render(
      <InfoTip label="About the range">Only this part is analyzed.</InfoTip>,
    );
    fireEvent.click(screen.getByRole("button", { name: "About the range" }));
    expect(
      screen.getByRole("dialog", { name: "About the range" }).textContent,
    ).toBe("Only this part is analyzed.");
  });

  it("moves focus to its first real control, past an (i)", () => {
    render(
      <Popover
        label="Setup status"
        trigger={(props) => (
          <button type="button" {...props}>
            Setup
          </button>
        )}
      >
        <InfoTip label="About the tools">Pinned builds.</InfoTip>
        <button type="button">Download missing tools</button>
      </Popover>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Download missing tools" }),
    );
  });

  it("focuses itself when an (i) is all it has", () => {
    render(
      <Popover
        label="Help"
        trigger={(props) => (
          <button type="button" {...props}>
            Help
          </button>
        )}
      >
        Some text <InfoTip label="More">More text.</InfoTip>
      </Popover>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    expect(document.activeElement).toBe(
      screen.getByRole("dialog", { name: "Help" }),
    );
  });
});

function MenuHarness({
  onRename = () => undefined,
  onDelete = () => undefined,
}: {
  onRename?: () => void;
  onDelete?: () => void;
}) {
  return (
    <Menu
      label="More actions"
      trigger={(props) => (
        <button type="button" {...props}>
          More
        </button>
      )}
    >
      <MenuLabel>Clip</MenuLabel>
      <MenuItem onSelect={onRename}>Rename</MenuItem>
      <MenuItem onSelect={() => undefined} disabled>
        Duplicate
      </MenuItem>
      <MenuItem href="https://twitch.tv" external>
        Open on Twitch
      </MenuItem>
      <MenuSeparator />
      <MenuItem onSelect={onDelete} tone="danger">
        Delete
      </MenuItem>
    </Menu>
  );
}

describe("Menu", () => {
  it("opens from the keyboard on the first or last item", () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole("button", { name: "More" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menu", { name: "More actions" })).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Rename");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Delete");
  });

  it("moves with arrows (wrapping, skipping disabled items), Home, End and letters", () => {
    render(<MenuHarness />);
    fireEvent.keyDown(screen.getByRole("button", { name: "More" }), {
      key: "Enter",
    });
    const menu = screen.getByRole("menu");
    const focused = () => document.activeElement?.textContent;

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(focused()).toBe("Open on Twitch");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(focused()).toBe("Delete");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(focused()).toBe("Rename");
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(focused()).toBe("Delete");
    fireEvent.keyDown(menu, { key: "Home" });
    expect(focused()).toBe("Rename");
    fireEvent.keyDown(menu, { key: "End" });
    expect(focused()).toBe("Delete");
    fireEvent.keyDown(menu, { key: "o" });
    expect(focused()).toBe("Open on Twitch");

    const link = screen.getByRole("menuitem", { name: "Open on Twitch" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(
      screen
        .getByRole("menuitem", { name: "Duplicate" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("activates with Enter or a click, then closes and returns focus", () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    render(<MenuHarness onRename={onRename} onDelete={onDelete} />);
    const trigger = screen.getByRole("button", { name: "More" });

    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Enter" });
    expect(onRename).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("closes when Tab leaves it", () => {
    render(<MenuHarness />);
    const trigger = screen.getByRole("button", { name: "More" });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("marks the chosen option in a picker menu", () => {
    render(
      <Menu
        label="Layout"
        trigger={(props) => (
          <button type="button" {...props}>
            Layout
          </button>
        )}
      >
        <MenuItem checked>Split facecam</MenuItem>
        <MenuItem checked={false}>Fill</MenuItem>
      </Menu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Layout" }));
    const [split, fill] = screen.getAllByRole("menuitemradio");
    expect(split.getAttribute("aria-checked")).toBe("true");
    expect(fill.getAttribute("aria-checked")).toBe("false");
  });
});

describe("nested overlays", () => {
  it("closes a tooltip and the popover it sits in with one Escape", () => {
    render(
      <Popover
        label="Clip actions"
        trigger={(props) => (
          <button type="button" {...props}>
            Actions
          </button>
        )}
      >
        <Tooltip content="Download clip">
          <button type="button">Download</button>
        </Tooltip>
      </Popover>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    const download = screen.getByRole("button", { name: "Download" });
    act(() => download.focus());
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();

    // A label that repeats its button's name isn't a layer of its own to close first.
    fireEvent.keyDown(download, { key: "Escape" });
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Clip actions" })).toBeNull();
  });

  it("closes a dialog with the first Escape while a tooltip in it shows", () => {
    const onClose = vi.fn();
    render(
      <Dialog labelledBy="clip-title" onClose={onClose}>
        <h2 id="clip-title">Clip 1</h2>
        <Tooltip content="Share">
          <button type="button">S</button>
        </Tooltip>
      </Dialog>,
    );
    const share = screen.getByRole("button", { name: "S" });
    act(() => share.focus());
    expect(screen.getByRole("tooltip", { hidden: true })).toBeTruthy();
    fireEvent.keyDown(share, { key: "Escape" });
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens an (i) tip and a menu inside a dialog, with focus staying in them", () => {
    // Both are portaled to <body>: the dialog's focus trap must not pull focus back and shut them.
    const onClose = vi.fn();
    render(
      <Dialog labelledBy="hl-title" onClose={onClose}>
        <h2 id="hl-title">Highlights video</h2>
        <InfoTip label="About the moments">Untick a moment.</InfoTip>
        <Menu
          label="Share"
          trigger={(props) => (
            <button type="button" {...props}>
              Share
            </button>
          )}
        >
          <MenuItem onSelect={() => undefined}>Copy link</MenuItem>
        </Menu>
      </Dialog>,
    );

    fireEvent.click(screen.getByRole("button", { name: "About the moments" }));
    const tip = screen.getByRole("dialog", { name: "About the moments" });
    expect(tip.textContent).toContain("Untick a moment.");
    expect(tip.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    const menu = screen.getByRole("menu", { name: "Share" });
    expect(menu.contains(document.activeElement)).toBe(true);
  });

  it("closes only the topmost one on Escape or an outside press", () => {
    render(
      <div>
        <Popover
          label="Setup status"
          trigger={(props) => (
            <button type="button" {...props}>
              Setup
            </button>
          )}
        >
          <InfoTip label="About the download">Pinned builds.</InfoTip>
          <button type="button">Download</button>
        </Popover>
        <button type="button">Elsewhere</button>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));
    const info = screen.getByRole("button", { name: "About the download" });
    fireEvent.click(info);
    expect(
      screen.getByRole("dialog", { name: "About the download" }),
    ).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "About the download" }),
    ).toBeNull();
    expect(screen.getByRole("dialog", { name: "Setup status" })).toBeTruthy();
    expect(document.activeElement).toBe(info);

    fireEvent.click(info);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Elsewhere" }));
    expect(
      screen.queryByRole("dialog", { name: "About the download" }),
    ).toBeNull();
    expect(screen.getByRole("dialog", { name: "Setup status" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Setup status" })).toBeNull();
  });
});
