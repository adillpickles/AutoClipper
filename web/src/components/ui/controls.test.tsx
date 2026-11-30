// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Avatar, initials } from "@/components/ui/avatar";
import { buttonClasses } from "@/components/ui/button";
import { FilterChips, FilterTag } from "@/components/ui/filter-chips";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import {
  formatEta,
  ordinal,
  ProgressPill,
} from "@/components/ui/progress-pill";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import { StatusChip, StatusDot } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { ThumbPicker } from "@/components/ui/thumb-picker";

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
});

describe("Button variants", () => {
  it("are all pills; primary is the white main action, danger is red text", () => {
    for (const variant of [
      "primary",
      "secondary",
      "ghost",
      "danger",
    ] as const) {
      expect(buttonClasses({ variant })).toContain("rounded-pill");
    }
    expect(buttonClasses({ variant: "primary" })).toContain("bg-primary");
    expect(buttonClasses({ variant: "primary" })).toContain("text-primary-ink");
    expect(buttonClasses({ variant: "secondary" })).toContain(
      "bg-surface-control",
    );
    expect(buttonClasses({ variant: "danger" })).toContain(
      "text-status-failed",
    );
    // Never a solid red button: only a tint on hover.
    expect(buttonClasses({ variant: "danger" })).not.toMatch(
      /(^|\s)bg-(danger|status-failed)(\s|$)/,
    );
    expect(buttonClasses({ size: "md" })).toContain("h-9");
    expect(buttonClasses({ size: "lg" })).toContain("h-10");
  });
});

function ToggleHarness() {
  const [view, setView] = useState<"grid" | "list" | "timeline">("grid");
  return (
    <>
      <SegmentedToggle
        label="View"
        iconOnly
        value={view}
        onChange={setView}
        options={[
          { value: "grid", label: "Grid", icon: <svg /> },
          { value: "list", label: "List", icon: <svg /> },
          { value: "timeline", label: "Timeline", icon: <svg /> },
        ]}
      />
      <output>{view}</output>
    </>
  );
}

describe("SegmentedToggle", () => {
  it("is a radio group with one Tab stop that arrows move and select", () => {
    render(<ToggleHarness />);
    const group = screen.getByRole("radiogroup", { name: "View" });
    const [grid, list, timeline] = screen.getAllByRole("radio");
    expect(grid.getAttribute("aria-checked")).toBe("true");
    expect([grid, list, timeline].map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    expect(list.getAttribute("aria-label")).toBe("List");

    grid.focus();
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(screen.getByRole("status").textContent).toBe("list");
    expect(document.activeElement).toBe(list);
    expect(list.tabIndex).toBe(0);

    fireEvent.keyDown(group, { key: "ArrowLeft" });
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(screen.getByRole("status").textContent).toBe("timeline");
    fireEvent.keyDown(group, { key: "Home" });
    expect(screen.getByRole("status").textContent).toBe("grid");
    fireEvent.keyDown(group, { key: "End" });
    expect(screen.getByRole("status").textContent).toBe("timeline");

    fireEvent.click(list);
    expect(screen.getByRole("status").textContent).toBe("list");
  });
});

function ChipsHarness() {
  const [state, setState] = useState("all");
  return (
    <>
      <FilterChips
        label="Filter by status"
        value={state}
        onChange={setState}
        options={[
          { value: "all", label: "All", count: 23 },
          { value: "running", label: "Running", tone: "running", count: 2 },
          { value: "failed", label: "Failed", tone: "failed", count: 1 },
        ]}
      />
      <output>{state}</output>
    </>
  );
}

describe("FilterChips", () => {
  it("shows counts, colors the active chip and moves with arrows", () => {
    // jsdom has no layout: place each chip 60px after the one before it.
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(
      function (this: HTMLElement) {
        const siblings = Array.from(this.parentElement?.children ?? []);
        return siblings.indexOf(this) * 60;
      },
    );
    render(<ChipsHarness />);
    const group = screen.getByRole("radiogroup", { name: "Filter by status" });
    const running = screen.getByRole("radio", { name: /running/i });
    expect(running.textContent).toContain("2");
    // Chip text is 11px.
    expect(running.className).toContain("text-2xs");
    const indicator = screen.getByTestId("filter-chip-indicator");
    expect(indicator.className).toContain("bg-status-neutral-soft");
    // The first placement doesn't slide in.
    expect(indicator.className).not.toContain("transition");

    fireEvent.keyDown(group, { key: "ArrowDown" });
    expect(screen.getByRole("status").textContent).toBe("running");
    expect(running.getAttribute("aria-checked")).toBe("true");
    expect(running.className).toContain("text-status-running");
    // One tint slides to the chosen chip, on the app's ease-out curve.
    expect(indicator.className).toContain("bg-status-running-soft");
    expect(indicator.className).toContain("duration-200");
    expect(indicator.className).toContain("ease-out");
    expect(document.activeElement).toBe(running);

    fireEvent.keyDown(group, { key: "ArrowRight" });
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(screen.getByRole("status").textContent).toBe("all");
    // Keys other than arrows, Home and End are left alone.
    fireEvent.keyDown(group, { key: "a" });
    expect(screen.getByRole("status").textContent).toBe("all");
    vi.restoreAllMocks();
  });
});

describe("ThumbPicker", () => {
  it("marks the selected thumbnail and selects with click and arrows", () => {
    const onChange = vi.fn();
    render(
      <ThumbPicker
        label="Caption style"
        value="bold"
        onChange={onChange}
        options={[
          { value: "classic", label: "Classic", thumb: <span /> },
          { value: "bold", label: "Bold", thumb: <span /> },
          { value: "boxed", label: "Boxed", thumb: <span />, disabled: true },
          { value: "minimal", label: "Minimal", thumb: <span /> },
        ]}
      />,
    );
    const bold = screen.getByRole("radio", { name: "Bold" });
    expect(bold.getAttribute("aria-checked")).toBe("true");
    expect(bold.tabIndex).toBe(0);

    fireEvent.click(screen.getByRole("radio", { name: "Classic" }));
    expect(onChange).toHaveBeenLastCalledWith("classic");

    // The disabled option is skipped.
    fireEvent.keyDown(screen.getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("minimal");
  });

  it("fades a row's ends while there's more to scroll to on that side", () => {
    render(
      <ThumbPicker
        label="Layout"
        value="a"
        onChange={() => {}}
        options={["a", "b", "c", "d"].map((value) => ({
          value,
          label: value,
          thumb: <span />,
        }))}
      />,
    );
    const row = screen.getByRole("radiogroup", { name: "Layout" });
    // It fits (jsdom lays nothing out): no fade.
    expect(row.style.maskImage).toBe("");

    // Wider than its box, scrolled to the start: the end fades.
    Object.defineProperty(row, "scrollWidth", { value: 400 });
    Object.defineProperty(row, "clientWidth", { value: 200 });
    fireEvent.scroll(row);
    expect(row.style.maskImage).toContain(
      "black calc(100% - 1.5rem), transparent)",
    );
    expect(row.style.maskImage).toMatch(/^linear-gradient\(to right, black,/);

    // In the middle both ends fade; at the end only the start does.
    row.scrollLeft = 100;
    fireEvent.scroll(row);
    expect(row.style.maskImage).toMatch(
      /^linear-gradient\(to right, transparent,.*transparent\)$/,
    );
    row.scrollLeft = 200;
    fireEvent.scroll(row);
    expect(row.style.maskImage).toMatch(/black\)$/);
  });

  it("can draw a picture narrower than its option, keeping the label's width", () => {
    render(
      <ThumbPicker
        label="Layout"
        value="a"
        onChange={() => {}}
        pictureClassName="w-12"
        options={[{ value: "a", label: "Split facecam", thumb: <span /> }]}
      />,
    );
    const option = screen.getByRole("radio", { name: "Split facecam" });
    expect(option.className).toContain("w-20");
    expect(option.firstElementChild?.className).toContain("w-12");
    expect(option.firstElementChild?.className).not.toContain("w-full");
  });
});

describe("Switch", () => {
  it("toggles and reports its state", () => {
    function Harness() {
      const [on, setOn] = useState(true);
      return <Switch label="Captions" checked={on} onCheckedChange={setOn} />;
    }
    render(<Harness />);
    const toggle = screen.getByRole("switch", { name: "Captions" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});

describe("SearchField", () => {
  function Harness() {
    const [q, setQ] = useState("");
    return (
      <>
        <SearchField
          label="Search analyses"
          value={q}
          onChange={setQ}
          shortcut
        />
        <button type="button">Elsewhere</button>
      </>
    );
  }

  it("clears with the button or Escape, and / focuses it", () => {
    render(<Harness />);
    const field = screen.getByRole("searchbox", { name: "Search analyses" });
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();

    fireEvent.change(field, { target: { value: "jynxzi" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect((field as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: "kai" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect((field as HTMLInputElement).value).toBe("");

    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    fireEvent.keyDown(elsewhere, { key: "/" });
    expect(document.activeElement).toBe(field);
  });
});

describe("Avatar", () => {
  it("falls back to initials when there is no image or it fails", () => {
    expect(initials("Jynxzi")).toBe("J");
    expect(initials("Kai Cenat")).toBe("KC");
    expect(initials("  ")).toBe("?");

    const { rerender } = render(<Avatar name="Kai Cenat" />);
    expect(screen.getByRole("img", { name: "Kai Cenat" }).textContent).toBe(
      "KC",
    );

    rerender(<Avatar name="Kai Cenat" src="https://example.com/a.png" />);
    const image = document.querySelector("img") as HTMLImageElement;
    expect(image).toBeTruthy();
    fireEvent.error(image);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Kai Cenat" }).textContent).toBe(
      "KC",
    );
  });
});

describe("status", () => {
  it("renders quiet chips and a pulsing running dot", () => {
    const { container } = render(
      <div>
        <StatusChip status="running" />
        <StatusChip status="queued">Queued · 2nd</StatusChip>
        <StatusDot status="done" />
      </div>,
    );
    const running = screen.getByText("Running");
    expect(running.className).toContain("bg-status-running-soft");
    expect(running.className).toContain("text-status-running");
    expect(screen.getByText("Queued · 2nd")).toBeTruthy();
    const pulses = container.querySelectorAll('[class*="animate-ping"]');
    expect(pulses).toHaveLength(1);
    expect(pulses[0].className).toContain("motion-safe:animate-ping");
  });
});

describe("ProgressPill", () => {
  it("formats places in line and time left", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "101st",
    ]);
    expect(formatEta(20)).toBe("<1 min left");
    expect(formatEta(240)).toBe("~4 min left");
    expect(formatEta(3600)).toBe("~1 h left");
    expect(formatEta(4800)).toBe("~1 h 20 min left");
  });

  it("renders the running, queued, done and failed variants", () => {
    render(
      <div>
        <ProgressPill state="running" percent={56.4} etaS={240} />
        <ProgressPill state="running" percent={40} label="Rendering" />
        <ProgressPill state="queued" position={2} />
        <ProgressPill state="done" />
        <ProgressPill state="failed" />
      </div>,
    );
    const [eta, rendering] = screen.getAllByRole("progressbar");
    expect(eta.textContent).toBe("56% · ~4 min left");
    expect(eta.getAttribute("aria-valuenow")).toBe("56");
    expect(rendering.textContent).toBe("Rendering 40%");
    expect(rendering.getAttribute("aria-label")).toBe("Rendering");
    expect(screen.getByText("Queued · 2nd")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Done" })).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    for (const el of document.querySelectorAll('[class*="animate-sheen"]')) {
      expect(el.className).toContain("motion-safe:animate-sheen");
    }
  });
});

describe("MediaTile", () => {
  it("links the whole tile and keeps overlay controls separate", () => {
    const onChecked = vi.fn();
    render(
      <MediaTile
        aspect="9/16"
        src="/thumb.jpg"
        title="Synthetic stream 1"
        meta="user_001 · 6:00"
        href="/jobs/job_1/results"
        overlays={{
          bottomRight: <MediaChip>0:30</MediaChip>,
          center: <ProgressPill state="queued" position={1} />,
        }}
        selection={{
          checked: false,
          onCheckedChange: onChecked,
          label: "Select Synthetic stream 1",
        }}
        highlighted
      />,
    );
    const link = screen.getByRole("link", { name: "Synthetic stream 1" });
    expect(link.getAttribute("href")).toBe("/jobs/job_1/results");
    expect(screen.getByText("user_001 · 6:00")).toBeTruthy();
    expect(screen.getByText("0:30")).toBeTruthy();
    expect(screen.getByText("Queued · 1st")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Synthetic stream 1" }),
    );
    expect(onChecked).toHaveBeenCalledWith(true);
    const cover = document.querySelector('[class*="aspect-[9/16]"]');
    expect(cover?.className).toContain("outline-accent");
  });

  it("opens through a button when given onOpen", () => {
    const onOpen = vi.fn();
    render(<MediaTile title="Clip 1" onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Clip 1" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });
});

describe("primitive options for the screen redesigns", () => {
  it("MediaTile has a row under the cover and a tooltip on the title", () => {
    render(
      <MediaTile
        aspect="9/16"
        title="Clutch 1v4"
        titleTooltip="Chat jumped to 6x its usual rate"
        onOpen={() => undefined}
        dimmed
        belowCover={
          <>
            <span>92</span>
            <button type="button">Download clip</button>
          </>
        }
      />,
    );
    const open = screen.getByRole("button", { name: "Clutch 1v4" });
    expect(
      document.getElementById(open.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toBe("Chat jumped to 6x its usual rate");
    const download = screen.getByRole("button", { name: "Download clip" });
    // The row sits above the tile's stretched click area.
    expect(download.parentElement?.className).toContain("z-[2]");
    expect(document.querySelector(".opacity-70")).toBeTruthy();
  });

  it("ProgressPill comes in a small size and says the place in line", () => {
    render(
      <div>
        <ProgressPill state="queued" position={2} inLine size="sm" />
        <ProgressPill state="done" size="sm" />
      </div>,
    );
    const queued = screen.getByText("Queued · 2nd in line");
    expect(queued.className).toContain("h-6");
    expect(screen.getByRole("img", { name: "Done" }).className).toContain(
      "size-5",
    );
  });

  it("ThumbPicker can be turned off as a whole and sized", () => {
    const onChange = vi.fn();
    render(
      <ThumbPicker
        label="Caption style"
        value="classic"
        onChange={onChange}
        size="sm"
        disabled
        options={[
          { value: "classic", label: "Classic", thumb: <span /> },
          { value: "bold", label: "Bold", thumb: <span /> },
        ]}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Caption style" });
    expect(group.getAttribute("aria-disabled")).toBe("true");
    const bold = screen.getByRole("radio", { name: "Bold" });
    expect(bold.hasAttribute("disabled")).toBe(true);
    expect(bold.className).toContain("w-14");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("FilterTag removes its filter", () => {
    const onRemove = vi.fn();
    render(<FilterTag label="Jynxzi" onRemove={onRemove} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Remove filter: Jynxzi" }),
    );
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
