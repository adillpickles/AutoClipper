// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CaptionLine } from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

import {
  CaptionsMenu,
  CaptionsPanelContent,
  CropToggle,
  LayoutMenu,
  LayoutPanelContent,
  ToolPanel,
  ToolStrip,
} from "./editor-controls";

afterEach(cleanup);

const LAYOUTS: readonly SetupLayout[] = ["stacked", "center_crop", "fit"];

/** Open a toolbar menu by its trigger's accessible name. */
function openMenu(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

describe("LayoutMenu", () => {
  it("names the current layout and checks only it in the menu", () => {
    render(
      <LayoutMenu
        layouts={LAYOUTS}
        value="center_crop"
        onChange={() => {}}
        disabled={false}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Layout: Fill" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    openMenu("Layout: Fill");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const items = screen.getAllByRole("menuitemradio");
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    // Only the layouts the server offers are in the menu.
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Split facecam",
      "Fill",
      "Full frame",
    ]);
    expect(
      screen.queryByRole("menuitemradio", { name: "Screen share" }),
    ).toBeNull();
  });

  it("reports the picked layout, and closes the menu", () => {
    const onChange = vi.fn();
    render(
      <LayoutMenu
        layouts={LAYOUTS}
        value="stacked"
        onChange={onChange}
        disabled={false}
      />,
    );
    openMenu("Layout: Split facecam");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Full frame" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("fit");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Layout: Split facecam" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("is disabled while an export is being made", () => {
    render(
      <LayoutMenu
        layouts={LAYOUTS}
        value="stacked"
        onChange={() => {}}
        disabled
      />,
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Layout: Split facecam",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("opens an empty menu when the server offers no layout", () => {
    const onChange = vi.fn();
    render(
      <LayoutMenu
        layouts={[]}
        value="fit"
        onChange={onChange}
        disabled={false}
      />,
    );
    openMenu("Layout: Full frame");
    expect(screen.getByRole("menu", { name: "Layout" })).toBeTruthy();
    expect(screen.queryAllByRole("menuitemradio")).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("CropToggle", () => {
  it("shows its pressed state and reports the opposite on click", () => {
    const onPressedChange = vi.fn();
    const { rerender } = render(
      <CropToggle
        pressed={false}
        onPressedChange={onPressedChange}
        disabled={false}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Crop" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(onPressedChange).toHaveBeenCalledWith(true);

    rerender(
      <CropToggle pressed onPressedChange={onPressedChange} disabled={false} />,
    );
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(onPressedChange).toHaveBeenLastCalledWith(false);
    expect(onPressedChange).toHaveBeenCalledTimes(2);
  });

  it("cannot be pressed while disabled", () => {
    render(<CropToggle pressed={false} onPressedChange={() => {}} disabled />);
    expect(
      (screen.getByRole("button", { name: "Crop" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("CaptionsMenu", () => {
  const styles = ["classic", "bold", "karaoke"] as const;

  it("picks a style on, and Off keeps the chosen style for next time", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CaptionsMenu
        styles={styles}
        captions={false}
        style="bold"
        onChange={onChange}
        available
        checking={false}
      />,
    );
    openMenu("Captions: Off");
    const off = screen.getByRole("menuitemradio", { name: "Off" });
    const bold = screen.getByRole("menuitemradio", { name: "Bold" });
    expect(off.getAttribute("aria-checked")).toBe("true");
    expect(bold.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Classic" }));
    expect(onChange).toHaveBeenCalledWith(true, "classic");

    rerender(
      <CaptionsMenu
        styles={styles}
        captions
        style="bold"
        onChange={onChange}
        available
        checking={false}
      />,
    );
    expect(screen.getByRole("button", { name: "Captions: Bold" })).toBeTruthy();
    openMenu("Captions: Bold");
    expect(
      screen
        .getByRole("menuitemradio", { name: "Bold" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Off" }));
    // Off keeps the style, so turning captions back on restores Bold.
    expect(onChange).toHaveBeenLastCalledWith(false, "bold");
  });

  it("is off and disabled, with the reason beside it, when the server cannot caption", () => {
    render(
      <CaptionsMenu
        styles={styles}
        captions
        style="bold"
        onChange={() => {}}
        available={false}
        checking={false}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Captions: Off" });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    const tip = screen.getByRole("button", { name: "Why captions are off" });
    fireEvent.click(tip);
    expect(screen.getByText(/can't burn in captions/)).toBeTruthy();
  });

  it("waits quietly while captions support is still being checked", () => {
    const { rerender } = render(
      <CaptionsMenu
        styles={styles}
        captions
        style="karaoke"
        onChange={() => {}}
        available={false}
        checking
      />,
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Captions: Off",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Why captions are off" }),
    ).toBeNull();

    // Once the server answers that captions work, the style shows but the menu stays
    // disabled only until checking ends.
    rerender(
      <CaptionsMenu
        styles={styles}
        captions
        style="karaoke"
        onChange={() => {}}
        available
        checking
      />,
    );
    const trigger = screen.getByRole("button", { name: "Captions: Karaoke" });
    expect((trigger as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Why captions are off" }),
    ).toBeNull();

    rerender(
      <CaptionsMenu
        styles={styles}
        captions
        style="karaoke"
        onChange={() => {}}
        available
        checking={false}
      />,
    );
    expect(
      (
        screen.getByRole("button", {
          name: "Captions: Karaoke",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });
});

describe("ToolStrip", () => {
  it("marks the open tool pressed, points it at its panel, and hands out its buttons", () => {
    const onToggle = vi.fn();
    const buttonRef = vi.fn();
    render(
      <ToolStrip
        active="captions"
        panelId="tool-panel"
        onToggle={onToggle}
        onClose={() => {}}
        buttonRef={buttonRef}
      />,
    );
    const group = screen.getByRole("group", { name: "Editor tools" });
    const layout = within(group).getByRole("button", { name: "Layout" });
    const captions = within(group).getByRole("button", { name: "Captions" });
    expect(layout.getAttribute("aria-pressed")).toBe("false");
    expect(layout.hasAttribute("aria-controls")).toBe(false);
    expect(layout.getAttribute("data-tour")).toBe("editor-layout");
    expect(captions.getAttribute("aria-pressed")).toBe("true");
    expect(captions.getAttribute("aria-controls")).toBe("tool-panel");
    expect(captions.getAttribute("data-tour")).toBe("editor-captions");
    expect(buttonRef).toHaveBeenCalledWith("layout", layout);
    expect(buttonRef).toHaveBeenCalledWith("captions", captions);

    fireEvent.click(layout);
    expect(onToggle).toHaveBeenCalledWith("layout");
    fireEvent.click(captions);
    expect(onToggle).toHaveBeenLastCalledWith("captions");
  });

  it("closes on Escape only from the pressed tool's button", () => {
    const onClose = vi.fn();
    render(
      <ToolStrip
        active="layout"
        panelId="tool-panel"
        onToggle={() => {}}
        onClose={onClose}
      />,
    );
    const layout = screen.getByRole("button", { name: "Layout" });
    const captions = screen.getByRole("button", { name: "Captions" });
    // Escape on the other tool (whose panel is not open) leaves it alone.
    fireEvent.keyDown(captions, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(layout, { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(layout, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does nothing on Escape when no tool is open", () => {
    const onClose = vi.fn();
    render(
      <ToolStrip
        active={null}
        panelId="tool-panel"
        onToggle={() => {}}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Layout" }), {
      key: "Escape",
    });
    fireEvent.keyDown(screen.getByRole("button", { name: "Captions" }), {
      key: "Escape",
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("ToolPanel", () => {
  it("is a labelled region that owns its keys, with a named close button", () => {
    const onClose = vi.fn();
    render(
      <ToolPanel id="panel-1" title="Layout" onClose={onClose}>
        <p>Panel body</p>
      </ToolPanel>,
    );
    const panel = screen.getByRole("region", { name: "Layout" });
    expect(panel.id).toBe("panel-1");
    expect(panel.hasAttribute("data-owns-keys")).toBe(true);
    expect(panel.tabIndex).toBe(-1);
    // The heading names the region.
    const heading = screen.getByRole("heading", { name: "Layout" });
    expect(panel.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(within(panel).getByText("Panel body")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close layout" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape pressed inside it, and stays open for other keys", () => {
    const onClose = vi.fn();
    render(
      <ToolPanel id="panel-1" title="Captions" onClose={onClose}>
        <button type="button">Inside</button>
      </ToolPanel>,
    );
    const inside = screen.getByRole("button", { name: "Inside" });
    fireEvent.keyDown(inside, { key: "ArrowRight" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(inside, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("takes focus on open when asked (the phone sheet)", () => {
    render(
      <ToolPanel id="panel-1" title="Layout" takeFocus onClose={() => {}}>
        <p>Body</p>
      </ToolPanel>,
    );
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "Layout" }),
    );
  });

  it("leaves focus where it was on open when not asked", () => {
    const button = document.createElement("button");
    button.textContent = "Before";
    document.body.appendChild(button);
    button.focus();
    render(
      <ToolPanel id="panel-1" title="Layout" onClose={() => {}}>
        <p>Body</p>
      </ToolPanel>,
    );
    expect(document.activeElement).toBe(button);
    button.remove();
  });
});

describe("LayoutPanelContent", () => {
  it("checks the current layout and only offers Reset framing after a box moved", () => {
    const onChange = vi.fn();
    const onResetFraming = vi.fn();
    const { rerender } = render(
      <LayoutPanelContent
        layouts={LAYOUTS}
        value="fit"
        onChange={onChange}
        disabled={false}
        framingEdited={false}
        onResetFraming={onResetFraming}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Layout" });
    expect(
      within(group)
        .getByRole("radio", { name: "Full frame" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(group)
        .getByRole("radio", { name: "Split facecam" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(screen.queryByRole("button", { name: "Reset framing" })).toBeNull();
    fireEvent.click(within(group).getByRole("radio", { name: "Fill" }));
    expect(onChange).toHaveBeenCalledWith("center_crop");

    rerender(
      <LayoutPanelContent
        layouts={LAYOUTS}
        value="fit"
        onChange={onChange}
        disabled={false}
        framingEdited
        onResetFraming={onResetFraming}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset framing" }));
    expect(onResetFraming).toHaveBeenCalledTimes(1);
  });

  it("disables every layout while disabled", () => {
    render(
      <LayoutPanelContent
        layouts={LAYOUTS}
        value="stacked"
        onChange={() => {}}
        disabled
        framingEdited={false}
        onResetFraming={() => {}}
      />,
    );
    for (const radio of screen.getAllByRole("radio")) {
      expect((radio as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe("CaptionsPanelContent", () => {
  const styles = ["classic", "bold"] as const;
  const lines: CaptionLine[] = [
    {
      text: "one two three four five six seven",
      start_s: 0,
      end_s: 5,
      words: [],
    },
  ];

  it("switches captions on and off, keeping the style either way", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="bold"
        onChange={onChange}
        available
        checking={false}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Show captions" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(false, "bold");

    rerender(
      <CaptionsPanelContent
        styles={styles}
        captions={false}
        style="bold"
        onChange={onChange}
        available
        checking={false}
      />,
    );
    expect(
      screen
        .getByRole("switch", { name: "Show captions" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.click(screen.getByRole("switch", { name: "Show captions" }));
    expect(onChange).toHaveBeenLastCalledWith(true, "bold");
  });

  it("turns captions on when a style is picked while they are off", () => {
    const onChange = vi.fn();
    render(
      <CaptionsPanelContent
        styles={styles}
        captions={false}
        style="classic"
        onChange={onChange}
        available
        checking={false}
      />,
    );
    // The styles are faded, not disabled: picking one is how they turn on.
    const picker = screen.getByTestId("caption-styles");
    expect(picker.className).toContain("opacity-50");
    const classic = screen.getByRole("radio", { name: "Classic" });
    expect((classic as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "Bold" }));
    expect(onChange).toHaveBeenCalledWith(true, "bold");
  });

  it("cannot be used while captions are unavailable or still being checked", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="classic"
        onChange={onChange}
        available={false}
        checking={false}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Show captions" });
    // Shown off (it cannot burn in), disabled, with the reason beside it.
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByRole("button", { name: "Why captions are off" }),
    ).toBeTruthy();
    expect(
      (screen.getByRole("radio", { name: "Classic" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    rerender(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="classic"
        onChange={onChange}
        available
        checking
      />,
    );
    expect(
      (
        screen.getByRole("switch", {
          name: "Show captions",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      screen.queryByRole("button", { name: "Why captions are off" }),
    ).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows the caption options only with a change handler, inert while captions are off", () => {
    const onCaptionOptionsChange = vi.fn();
    const { rerender } = render(
      <CaptionsPanelContent
        styles={styles}
        captions={false}
        style="classic"
        onChange={() => {}}
        onCaptionOptionsChange={onCaptionOptionsChange}
        optionsSupported
        available
        checking={false}
      />,
    );
    const options = screen.getByTestId("caption-options");
    expect(options.className).toContain("opacity-45");
    expect(
      options.hasAttribute("inert") ||
        (options as HTMLElement & { inert: boolean }).inert,
    ).toBe(true);

    rerender(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="classic"
        onChange={() => {}}
        onCaptionOptionsChange={onCaptionOptionsChange}
        optionsSupported
        available
        checking={false}
      />,
    );
    expect(screen.getByTestId("caption-options").className).not.toContain(
      "opacity-45",
    );

    // Without a handler there is no options control at all.
    cleanup();
    render(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="classic"
        onChange={() => {}}
        available
        checking={false}
      />,
    );
    expect(screen.queryByTestId("caption-options")).toBeNull();
    expect(screen.queryByTestId("caption-options-unsupported")).toBeNull();
  });

  it("says when the server is too old for caption options", () => {
    render(
      <CaptionsPanelContent
        styles={styles}
        captions
        style="classic"
        onChange={() => {}}
        onCaptionOptionsChange={() => {}}
        optionsSupported={false}
        available
        checking={false}
      />,
    );
    expect(
      screen.getByTestId("caption-options-unsupported").textContent,
    ).toContain("need a newer AutoClipper server");
    expect(screen.queryByTestId("caption-options")).toBeNull();
  });

  it("pins the clip's first words above the swatches on a phone, only while captions show", () => {
    const base = {
      styles,
      style: "classic" as const,
      onChange: () => {},
      onCaptionOptionsChange: () => {},
      available: true,
      checking: false,
      phone: true,
      captionLines: lines,
    };
    const { rerender } = render(<CaptionsPanelContent {...base} captions />);
    const preview = screen.getByTestId("mobile-caption-preview");
    expect(preview.textContent).toContain("one two three four five");
    expect(preview.textContent).not.toContain("six");

    // Wide screen: the canvas shows the live caption, so no pinned preview.
    rerender(<CaptionsPanelContent {...base} captions phone={false} />);
    expect(screen.queryByTestId("mobile-caption-preview")).toBeNull();

    // Captions off on a phone: nothing to preview.
    rerender(<CaptionsPanelContent {...base} captions={false} />);
    expect(screen.queryByTestId("mobile-caption-preview")).toBeNull();
  });
});
