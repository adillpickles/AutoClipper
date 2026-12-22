// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CAPTION_STYLES,
  type CaptionOptions,
  type CaptionStyle,
} from "@/lib/api/types";

import {
  CaptionOptionsControl,
  captionOptionNotes,
  colorName,
} from "./caption-options";
import { captionSamplePosition, litColor } from "./style-samples";

afterEach(cleanup);

const NONE: CaptionOptions = {
  text_color: null,
  stroke_color: null,
  highlight_color: null,
  placement: null,
};

function Control({
  style = "classic",
  initial = null,
  onChange = () => {},
  unsupported = false,
}: {
  style?: CaptionStyle;
  initial?: CaptionOptions | null;
  onChange?: (next: CaptionOptions | null) => void;
  unsupported?: boolean;
}) {
  const [value, setValue] = useState(initial);
  return (
    <CaptionOptionsControl
      style={style}
      value={value}
      layout="stacked"
      unsupported={unsupported}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function row(name: string): HTMLElement {
  return screen.getByRole("radiogroup", { name });
}

describe("CaptionOptionsControl", () => {
  it("starts on each option's style default and reports changes as the server keeps them", () => {
    const onChange = vi.fn();
    render(<Control onChange={onChange} />);
    for (const name of ["Text", "Outline", "Highlight"]) {
      expect(
        within(row(name)).getAllByRole("radio")[0].getAttribute("aria-checked"),
      ).toBe("true");
    }
    expect(
      within(row("Text")).getAllByRole("radio")[0].getAttribute("aria-label"),
    ).toBe("Style default (White)");
    // Classic lights no word of its own.
    expect(
      within(row("Highlight"))
        .getAllByRole("radio")[0]
        .getAttribute("aria-label"),
    ).toBe("Style default (none)");

    fireEvent.click(within(row("Text")).getByRole("radio", { name: "Green" }));
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      text_color: "#4ADE80",
    });
    fireEvent.click(screen.getByRole("radio", { name: "Top" }));
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      text_color: "#4ADE80",
      placement: "top",
    });
    // Back to the style's own value, one option at a time: all default is null.
    fireEvent.click(within(row("Text")).getAllByRole("radio")[0]);
    fireEvent.click(screen.getByRole("radio", { name: "Default" }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("takes a custom colour, upper-cased, and names it only once it's chosen", () => {
    const onChange = vi.fn();
    render(<Control onChange={onChange} />);
    // A button opens the browser's picker; until a custom colour is chosen its name has none
    // (the picker itself always holds one, so it's hidden from assistive technology).
    const button = screen.getByRole("button", {
      name: "Custom outline colour",
    });
    const picker = screen.getByTestId("custom-stroke_color");
    expect(picker.getAttribute("aria-hidden")).toBe("true");
    expect(picker.tabIndex).toBe(-1);
    const showPicker = vi.fn();
    Object.defineProperty(picker, "showPicker", { value: showPicker });
    fireEvent.click(button);
    expect(showPicker).toHaveBeenCalled();

    fireEvent.change(picker, { target: { value: "#12ab34" } });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      stroke_color: "#12AB34",
    });
    // No chip is chosen; the button names the colour and Tab lands on "Style default".
    for (const radio of within(row("Outline")).getAllByRole("radio")) {
      expect(radio.getAttribute("aria-checked")).toBe("false");
    }
    expect(
      screen.getByRole("button", { name: "Custom outline colour: #12AB34" }),
    ).toBeTruthy();
    expect(within(row("Outline")).getAllByRole("radio")[0].tabIndex).toBe(0);
  });

  it("gives every chip and placement a 40px target on a phone", () => {
    render(<Control />);
    const targets = [
      ...within(row("Text")).getAllByRole("radio"),
      screen.getByRole("button", { name: "Custom text colour" }),
    ];
    for (const target of targets) {
      expect(target.className).toContain("max-sm:size-10");
    }
    for (const placement of within(row("Placement")).getAllByRole("radio")) {
      expect(placement.className).toContain("max-sm:h-10");
    }
  });

  it("names every placement, also where there's no room for its icon", () => {
    render(<Control />);
    const names = within(row("Placement"))
      .getAllByRole("radio")
      .map((placement) => {
        // The name is always shown; the icon only where the segments are wide enough for both.
        const name = placement.querySelector("span");
        expect(name?.className).not.toContain("hidden");
        expect(placement.querySelector("svg")?.getAttribute("class")).toContain(
          "@xs/rows:block",
        );
        return name?.textContent;
      });
    // No "Bottom" (#353): it sat where four of the five styles already do.
    expect(names).toEqual(["Default", "Top", "Middle"]);
  });

  it("draws each placement's icon differently", () => {
    render(<Control />);
    const icons = within(screen.getByRole("radiogroup", { name: "Placement" }))
      .getAllByRole("radio")
      .map((placement) => {
        const bar = placement.querySelector("svg path");
        return `${bar?.getAttribute("d")} ${bar?.getAttribute("stroke-dasharray")}`;
      });
    expect(new Set(icons).size).toBe(3);
  });

  it("moves through the colours with the arrow keys", () => {
    const onChange = vi.fn();
    render(<Control onChange={onChange} />);
    fireEvent.keyDown(row("Highlight"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      highlight_color: "#FFFFFF",
    });
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "Placement" }), {
      key: "End",
    });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      highlight_color: "#FFFFFF",
      placement: "center",
    });
  });

  it("puts the style's own look back in one click", () => {
    const onChange = vi.fn();
    render(
      <Control
        initial={{ ...NONE, text_color: "#F472B6", placement: "center" }}
        onChange={onChange}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Reset colours and placement" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(
      screen.queryByRole("button", { name: "Reset colours and placement" }),
    ).toBeNull();
  });

  it("previews the colours and the placement on the layout's picture", () => {
    render(
      <Control
        style="bold"
        initial={{ ...NONE, text_color: "#22D3EE", placement: "center" }}
      />,
    );
    const preview = screen.getByTestId("caption-options-preview");
    expect(preview.querySelector("img")?.getAttribute("src")).toBe(
      "/layouts/previews.svg#stacked",
    );
    expect(
      preview
        .querySelector("[data-caption-edge]")
        ?.getAttribute("data-caption-edge"),
    ).toBe("center");
    const sample = preview.querySelector("[data-sample-style]") as HTMLElement;
    expect(sample.style.color).toBe("rgb(34, 211, 238)");
    // Bold's lit word keeps its own yellow.
    expect(
      (sample.querySelector("[data-lit]") as HTMLElement).style.color,
    ).toBe("rgb(255, 230, 0)");
  });

  it("says why when the server doesn't render them", () => {
    render(<Control unsupported />);
    expect(
      screen.getByTestId("caption-options-unsupported").textContent,
    ).toMatch(/newer AutoClipper server/);
    expect(screen.queryByRole("radiogroup", { name: "Text" })).toBeNull();
  });

  it("puts the highlights preview's default caption near the bottom", () => {
    render(
      <CaptionOptionsControl
        style="classic"
        value={null}
        onChange={() => {}}
        layout={null}
      />,
    );
    const sample = screen
      .getByTestId("caption-options-preview")
      .querySelector("[data-caption-edge]") as HTMLElement;
    expect(sample.getAttribute("data-caption-edge")).toBe("center");
    expect(sample.style.top).toBe("90%");
    expect(
      screen.queryByRole("slider", { name: "Caption position" }),
    ).toBeNull();
  });

  it("drags or arrows the caption to a height and clears it with a placement", () => {
    function Draggable({
      onChange,
    }: {
      onChange: (next: CaptionOptions | null) => void;
    }) {
      const [value, setValue] = useState<CaptionOptions | null>(null);
      return (
        <CaptionOptionsControl
          style="classic"
          value={value}
          layout={null}
          positionDraggable
          onChange={(next) => {
            setValue(next);
            onChange(next);
          }}
        />
      );
    }
    const onChange = vi.fn();
    render(<Draggable onChange={onChange} />);
    const preview = screen.getByRole("slider", { name: "Caption position" });
    expect(preview.getAttribute("aria-valuenow")).toBe("90");
    expect(preview.getAttribute("aria-valuetext")).toBe("90% from the top");
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(preview, { button: 0, clientY: 90, pointerId: 1 });
    fireEvent.pointerMove(preview, { clientY: 25, pointerId: 1 });
    fireEvent.pointerUp(preview, { clientY: 25, pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement_y: 0.25,
    });
    expect(preview.getAttribute("aria-valuenow")).toBe("25");
    const sample = preview.querySelector("[data-caption-edge]") as HTMLElement;
    expect(sample.getAttribute("data-caption-edge")).toBe("center");
    expect(sample.style.top).toBe("25%");
    // None of the presets is checked; Default stays the group's Tab stop.
    for (const name of ["Default", "Top", "Middle"]) {
      expect(
        screen.getByRole("radio", { name }).getAttribute("aria-checked"),
      ).toBe("false");
    }
    expect(
      (screen.getByRole("radio", { name: "Default" }) as HTMLButtonElement)
        .tabIndex,
    ).toBe(0);

    // Arrow keys move 5% at a time; Home and End go to the ends.
    preview.focus();
    fireEvent.keyDown(preview, { key: "ArrowUp" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement_y: 0.2,
    });
    fireEvent.keyDown(preview, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement_y: 0.05,
    });
    fireEvent.keyDown(preview, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement_y: 0.95,
    });

    // A preset replaces the dragged height; Reset clears everything.
    fireEvent.click(screen.getByRole("radio", { name: "Top" }));
    expect(
      screen.getByRole("radio", { name: "Top" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement: "top",
    });
    fireEvent.pointerDown(preview, { button: 0, clientY: 50, pointerId: 1 });
    fireEvent.pointerMove(preview, { clientY: 50, pointerId: 1 });
    fireEvent.pointerUp(preview, { clientY: 50, pointerId: 1 });
    fireEvent.click(
      screen.getByRole("button", { name: "Reset colours and placement" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("clamps API placement_y for display the way the renderer keeps the block in frame", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CaptionOptionsControl
        style="classic"
        value={{ ...NONE, placement_y: 1.0 }}
        layout={null}
        positionDraggable
        onChange={onChange}
      />,
    );
    let preview = screen.getByRole("slider", { name: "Caption position" });
    let sample = preview.querySelector("[data-caption-edge]") as HTMLElement;
    // Classic's block (42 px + 9 px border either side at 1920) clamps its centre to 97.34 %.
    expect(preview.getAttribute("aria-valuenow")).toBe("97");
    expect(preview.getAttribute("aria-valuetext")).toBe("97% from the top");
    expect(sample.style.top).toBe("97%");
    expect(parseFloat(sample.style.top)).toBeLessThan(100);

    rerender(
      <CaptionOptionsControl
        style="classic"
        value={{ ...NONE, placement_y: 0.02 }}
        layout={null}
        positionDraggable
        onChange={onChange}
      />,
    );
    preview = screen.getByRole("slider", { name: "Caption position" });
    sample = preview.querySelector("[data-caption-edge]") as HTMLElement;
    expect(preview.getAttribute("aria-valuenow")).toBe("3");
    expect(sample.style.top).toBe("3%");
    // The first keyboard step starts from the shown position, not a clamped 5 %.
    preview.focus();
    fireEvent.keyDown(preview, { key: "ArrowDown" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...NONE,
      placement_y: 0.08,
    });
  });
});

describe("captionOptionNotes", () => {
  it("warns when the lit word would be the text's colour", () => {
    expect(
      captionOptionNotes("bold", { ...NONE, text_color: "#ffe600" }, null),
    ).toEqual([
      "The highlighted word is the same colour as the text, so it won't stand out.",
    ]);
    expect(
      captionOptionNotes(
        "karaoke",
        { ...NONE, highlight_color: "#FFFFFF" },
        null,
      ),
    ).toEqual([
      "The spoken words are the same colour as the rest, so they won't light up.",
    ]);
    // Classic lights nothing unless a highlight is set.
    expect(captionOptionNotes("classic", null, null)).toEqual([]);
  });

  it("warns for every style that lights a word, whichever colour makes them match", () => {
    const sameColour =
      "The highlighted word is the same colour as the text, so it won't stand out.";
    // Bold lights its word yellow on its own: a yellow text hides it, as does a highlight
    // picked to match the text.
    expect(
      captionOptionNotes("bold", { ...NONE, text_color: "#FFE600" }, "stacked"),
    ).toEqual([sameColour]);
    expect(
      captionOptionNotes(
        "bold",
        { ...NONE, text_color: "#22D3EE", highlight_color: "#22d3ee" },
        "center_crop",
      ),
    ).toEqual([sameColour]);
    // Karaoke lights the spoken words green on its own.
    expect(
      captionOptionNotes("karaoke", { ...NONE, text_color: "#4ADE80" }, null),
    ).toEqual([
      "The spoken words are the same colour as the rest, so they won't light up.",
    ]);
    // Classic, Boxed and Minimal light a word only with a highlight colour, white text by default.
    for (const style of ["classic", "boxed", "minimal"] as const) {
      expect(
        captionOptionNotes(
          style,
          { ...NONE, highlight_color: "#FFFFFF" },
          null,
        ),
      ).toEqual([sameColour]);
      expect(
        captionOptionNotes(
          style,
          { ...NONE, highlight_color: "#FFE600" },
          null,
        ),
      ).toEqual([]);
    }
  });

  it("warns when a placement puts captions over the facecam", () => {
    expect(
      captionOptionNotes("classic", { ...NONE, placement: "top" }, "stacked"),
    ).toEqual([
      "On Split facecam, Top puts the captions on the facecam, across the streamer; Default keeps them on the content.",
    ]);
    expect(
      captionOptionNotes(
        "classic",
        { ...NONE, placement: "center" },
        "screenshare",
      ),
    ).toEqual([
      "On Screen share, Middle puts the captions over the facecam; Default keeps them on the seam above it.",
    ]);
    expect(
      captionOptionNotes("classic", { ...NONE, placement: "top" }, "fit"),
    ).toEqual([]);
    // Not when the clip shows no facecam (none found, or no part framed with one).
    expect(
      captionOptionNotes(
        "classic",
        { ...NONE, placement: "top" },
        "stacked",
        false,
      ),
    ).toEqual([]);
  });
});

describe("caption samples", () => {
  it("light the style's own word, or the chosen colour", () => {
    expect(litColor("bold", null)).toBe("#FFE600");
    expect(litColor("karaoke", null)).toBe("#4ADE80");
    expect(litColor("classic", null)).toBeNull();
    expect(litColor("classic", { ...NONE, highlight_color: "#F472B6" })).toBe(
      "#F472B6",
    );
  });

  it("sit where the renderer puts them", () => {
    const unplaced = { centerY: 74, minimalBottom: 19.3 };
    expect(
      captionSamplePosition({ style: "classic", placement: null, ...unplaced }),
    ).toEqual({ edge: "center", percent: 74 });
    expect(
      captionSamplePosition({ style: "minimal", placement: null, ...unplaced }),
    ).toEqual({ edge: "bottom", percent: 19.3 });
    // A placement is the same for every style: 300 px down (of 1920), or the middle.
    expect(
      captionSamplePosition({
        style: "minimal",
        placement: "top",
        ...unplaced,
      }),
    ).toEqual({ edge: "top", percent: (300 / 1920) * 100 });
    expect(
      captionSamplePosition({
        style: "bold",
        placement: "center",
        ...unplaced,
      }),
    ).toEqual({ edge: "center", percent: 50 });
    // A dragged height centres the block at that share; a placement still wins.
    expect(
      captionSamplePosition({
        style: "minimal",
        placement: null,
        placementY: 0.25,
        ...unplaced,
      }),
    ).toEqual({ edge: "center", percent: 25 });
    expect(
      captionSamplePosition({
        style: "minimal",
        placement: "top",
        placementY: 0.25,
        ...unplaced,
      }),
    ).toEqual({ edge: "top", percent: (300 / 1920) * 100 });
  });

  it("put every style somewhere different for each placement offered", () => {
    // The vertical clip's own heights (overview § 4.6): 460 px up, minimal 370 (of 1920).
    const unplaced = { centerY: 74, minimalBottom: (370 / 1920) * 100 };
    for (const style of CAPTION_STYLES) {
      const places = [null, "top", "center"].map((placement) =>
        JSON.stringify(
          captionSamplePosition({
            style,
            placement: placement as CaptionOptions["placement"],
            ...unplaced,
          }),
        ),
      );
      expect(new Set(places).size, style).toBe(3);
    }
  });

  it("names the ready-made colours and spells out the rest", () => {
    expect(colorName("#ffe600")).toBe("Yellow");
    expect(colorName("#123abc")).toBe("#123ABC");
  });
});
