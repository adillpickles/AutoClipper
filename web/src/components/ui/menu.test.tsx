// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/ui/menu";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    onKeyDown,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
    onKeyDown?: (event: React.KeyboardEvent<HTMLAnchorElement>) => void;
  } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        event.preventDefault();
      }}
      onKeyDown={onKeyDown}
      {...rest}
    >
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
});

function Harness({
  onPick = () => undefined,
  onOpenLink = () => undefined,
}: {
  onPick?: () => void;
  onOpenLink?: () => void;
}) {
  return (
    <Menu
      label="Actions"
      trigger={(props) => (
        <button type="button" {...props}>
          Actions
        </button>
      )}
    >
      <MenuLabel>Group</MenuLabel>
      <MenuItem onSelect={onPick} icon={<span data-testid="pick-icon">★</span>}>
        Pick me
      </MenuItem>
      <MenuItem href="/there" onSelect={onOpenLink}>
        Go there
      </MenuItem>
      <MenuItem href="/blocked" disabled>
        Blocked link
      </MenuItem>
      <MenuItem onSelect={() => undefined} tone="danger">
        Remove
      </MenuItem>
      <MenuSeparator />
      <MenuItem onSelect={() => undefined}>Last</MenuItem>
    </Menu>
  );
}

const trigger = () =>
  screen.getByRole("button", { name: "Actions" }) as HTMLElement;
const focusedText = () => document.activeElement?.textContent;

describe("Menu open and close", () => {
  it("opens on Space on the trigger and toggles closed on a second click", () => {
    render(<Harness />);
    const button = trigger();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-controls")).toBeNull();

    fireEvent.keyDown(button, { key: " " });
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe(menu.id);
    expect(focusedText()).toContain("Pick me");

    fireEvent.click(button);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.getAttribute("aria-controls")).toBeNull();
  });

  it("closes on an outside press without moving focus back to the trigger", () => {
    render(
      <div>
        <Harness />
        <button type="button">Elsewhere</button>
      </div>,
    );
    fireEvent.click(trigger());
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).not.toBe(trigger());
  });

  it("widths itself to the trigger when asked", () => {
    render(
      <Menu
        label="Preset"
        matchTriggerWidth
        trigger={(props) => (
          <button type="button" {...props}>
            Preset
          </button>
        )}
      >
        <MenuItem onSelect={() => undefined}>One</MenuItem>
      </Menu>,
    );
    const button = screen.getByRole("button", { name: "Preset" });
    Object.defineProperty(button, "offsetWidth", {
      value: 180,
      configurable: true,
    });
    fireEvent.click(button);
    expect((screen.getByRole("menu") as HTMLElement).style.minWidth).toBe(
      "180px",
    );
  });

  it("focuses the menu itself when it has no items", () => {
    render(
      <Menu
        label="Empty"
        trigger={(props) => (
          <button type="button" {...props}>
            Empty
          </button>
        )}
      >
        <MenuLabel>Nothing here</MenuLabel>
      </Menu>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Empty" }), {
      key: "ArrowDown",
    });
    const menu = screen.getByRole("menu", { name: "Empty" });
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(menu);
    expect(screen.getByRole("menu")).toBe(menu);
  });
});

describe("MenuItem", () => {
  it("activates with Space, renders its icon, and marks danger items", () => {
    const onPick = vi.fn();
    render(<Harness onPick={onPick} />);
    fireEvent.click(trigger());

    const pick = screen.getByRole("menuitem", { name: /Pick me/ });
    expect(screen.getByTestId("pick-icon")).toBeTruthy();
    expect(
      screen.getByTestId("pick-icon").closest('[aria-hidden="true"]'),
    ).toBeTruthy();

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: " " });
    expect(onPick).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(pick.className).not.toContain("text-status-failed");

    fireEvent.click(trigger());
    expect(
      screen.getByRole("menuitem", { name: "Remove" }).className,
    ).toContain("text-status-failed");
  });

  it("renders internal links plainly, selects on click or Space, and blocks disabled links", () => {
    const onOpenLink = vi.fn();
    render(<Harness onOpenLink={onOpenLink} />);
    fireEvent.click(trigger());

    const link = screen.getByRole("menuitem", { name: "Go there" });
    expect(link.getAttribute("href")).toBe("/there");
    expect(link.getAttribute("target")).toBeNull();
    expect(screen.queryByRole("link", { name: "Blocked link" })).toBeNull();
    const blocked = screen.getByRole("menuitem", { name: "Blocked link" });
    expect(blocked.getAttribute("aria-disabled")).toBe("true");

    // Space on a link item clicks it (and selects).
    link.focus();
    fireEvent.keyDown(link, { key: " " });
    expect(onOpenLink).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not activate a disabled item with Enter or Space", () => {
    const onPick = vi.fn();
    render(
      <Menu
        label="L"
        trigger={(props) => (
          <button type="button" {...props}>
            L
          </button>
        )}
      >
        <MenuItem onSelect={onPick} disabled>
          Nope
        </MenuItem>
      </Menu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "L" }));
    const item = screen.getByRole("menuitem", { name: "Nope" });
    // A disabled item can still receive programmatic focus; keys must not fire it.
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.keyDown(item, { key: " " });
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("renders the label and separator as non-items", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    expect(screen.getByRole("separator")).toBeTruthy();
    const label = screen.getByText("Group");
    expect(label.getAttribute("role")).toBe("presentation");
    expect(screen.queryByRole("menuitem", { name: "Group" })).toBeNull();
  });
});

describe("Menu typeahead", () => {
  function TypeaheadHarness() {
    return (
      <Menu
        label="Fruit"
        trigger={(props) => (
          <button type="button" {...props}>
            Fruit
          </button>
        )}
      >
        <MenuItem onSelect={() => undefined}>Apple</MenuItem>
        <MenuItem onSelect={() => undefined}>Apricot</MenuItem>
        <MenuItem onSelect={() => undefined}>Banana</MenuItem>
      </Menu>
    );
  }

  it("cycles through items starting with the letter, case-insensitively", () => {
    render(<TypeaheadHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Fruit" }));
    const menu = screen.getByRole("menu");
    expect(focusedText()).toBe("Apple");

    fireEvent.keyDown(menu, { key: "a" });
    expect(focusedText()).toBe("Apricot");
    fireEvent.keyDown(menu, { key: "A" });
    expect(focusedText()).toBe("Apple");
    fireEvent.keyDown(menu, { key: "B" });
    expect(focusedText()).toBe("Banana");
  });

  it("stays put for an unmatched letter and ignores modified letters", () => {
    render(<TypeaheadHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Fruit" }));
    const menu = screen.getByRole("menu");

    fireEvent.keyDown(menu, { key: "z" });
    expect(focusedText()).toBe("Apple");
    fireEvent.keyDown(menu, { key: "b", ctrlKey: true });
    expect(focusedText()).toBe("Apple");
    fireEvent.keyDown(menu, { key: "b", metaKey: true });
    expect(focusedText()).toBe("Apple");
  });
});
