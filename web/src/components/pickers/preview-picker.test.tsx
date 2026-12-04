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

import { LayoutThumbPicker } from "./style-pickers";
import { PreviewPicker, type DescribeMode } from "./preview-picker";

afterEach(cleanup);

const OPTIONS = [
  { value: "a", label: "Alpha", description: "First one", thumb: <span /> },
  { value: "b", label: "Beta", description: "Second one", thumb: <span /> },
  { value: "c", label: "Gamma", description: "Third one", thumb: <span /> },
] as const;

type Value = (typeof OPTIONS)[number]["value"];

function Picker({
  describe,
  onChange = () => {},
  disabled = false,
}: {
  describe?: DescribeMode;
  onChange?: (value: Value) => void;
  disabled?: boolean;
}) {
  const [value, setValue] = useState<Value>("a");
  return (
    <PreviewPicker
      label="Pick"
      options={OPTIONS}
      value={value}
      describe={describe}
      disabled={disabled}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

function radio(name: string): HTMLElement {
  return screen.getByRole("radio", { name });
}

describe("PreviewPicker", () => {
  it("is a radio group with one tab stop that arrows move through", () => {
    const onChange = vi.fn();
    render(<Picker onChange={onChange} />);
    const group = screen.getByRole("radiogroup", { name: "Pick" });
    expect(radio("Alpha").getAttribute("aria-checked")).toBe("true");
    expect(radio("Alpha").tabIndex).toBe(0);
    expect(radio("Beta").tabIndex).toBe(-1);

    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("b");
    expect(radio("Beta").getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radio("Beta"));

    fireEvent.click(radio("Gamma"));
    expect(onChange).toHaveBeenLastCalledWith("c");
  });

  it("marks the selection beside the name, never over the picture", () => {
    render(<Picker />);
    const selected = radio("Alpha");
    // The check sits in the name line; the picture (the first child) has nothing on it.
    const picture = selected.firstElementChild as HTMLElement;
    expect(picture.querySelector("svg")).toBeNull();
    expect(selected.querySelectorAll("svg")).toHaveLength(1);
    expect(radio("Beta").querySelector("svg")).toBeNull();
  });

  it("keeps each name on one line in a row, so the check never pushes it onto a second", () => {
    const { unmount } = render(
      <PreviewPicker
        label="Pick"
        options={OPTIONS}
        value="a"
        onChange={() => {}}
        layout="row"
      />,
    );
    const name = (value: string) =>
      within(radio(value)).getByText(value, { selector: "span" });
    expect(name("Alpha").className).toContain("whitespace-nowrap");
    expect(name("Alpha").querySelector("svg")).toBeTruthy();
    expect(name("Beta").className).toContain("whitespace-nowrap");
    unmount();
    // A grid's columns can be narrow (a phone), so a long name wraps there instead.
    render(
      <PreviewPicker
        label="Pick"
        options={OPTIONS}
        value="a"
        onChange={() => {}}
        layout="grid"
      />,
    );
    expect(name("Alpha").className).not.toContain("whitespace-nowrap");
    expect(name("Alpha").className).toContain("break-words");
  });

  it("describes every option under its name with `each`", () => {
    render(<Picker describe="each" />);
    expect(radio("Alpha").getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText("Second one")).toBeTruthy();
    const describedBy = radio("Beta").getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Second one",
    );
    expect(screen.queryByTestId("picker-description")).toBeNull();
  });

  it("shows one line for the selected option, or the one under the pointer, with `selected`", () => {
    render(<Picker describe="selected" />);
    const line = screen.getByTestId("picker-description");
    expect(line.textContent).toBe("First one");
    // A screen reader hears each option's own line, not the shared one.
    expect(line.getAttribute("aria-hidden")).toBe("true");
    const describedBy = radio("Gamma").getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toBe("Third one");

    fireEvent.pointerEnter(radio("Gamma"));
    expect(line.textContent).toBe("Third one");
    fireEvent.pointerLeave(screen.getByRole("radiogroup"));
    expect(line.textContent).toBe("First one");

    fireEvent.click(radio("Beta"));
    expect(line.textContent).toBe("Second one");
  });

  it("adds no descriptions with `none`", () => {
    render(<Picker describe="none" />);
    expect(radio("Alpha").getAttribute("aria-describedby")).toBeNull();
    expect(screen.queryByText("First one")).toBeNull();
  });

  it("turns the whole group off", () => {
    const onChange = vi.fn();
    render(<Picker disabled onChange={onChange} />);
    for (const option of screen.getAllByRole("radio")) {
      expect((option as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("LayoutThumbPicker", () => {
  it("names each layout and says what it does", () => {
    render(
      <LayoutThumbPicker
        layouts={["stacked", "center_crop", "fit", "screenshare"]}
        value="center_crop"
        onChange={() => {}}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Layout" });
    const names = within(group)
      .getAllByRole("radio")
      .map((option) => option.getAttribute("aria-label"));
    expect(names).toEqual([
      "Split facecam",
      "Fill",
      "Full frame",
      "Screen share",
    ]);
    expect(screen.getByTestId("picker-description").textContent).toBe(
      "Zooms into the middle to fill the screen",
    );
    const fit = within(group).getByRole("radio", { name: "Full frame" });
    expect(
      document.getElementById(fit.getAttribute("aria-describedby")!)
        ?.textContent,
    ).toBe("The whole stream on a blurred backdrop");
    expect(fit.querySelector("img")?.getAttribute("src")).toBe(
      "/layouts/previews.svg#fit",
    );
  });
});
