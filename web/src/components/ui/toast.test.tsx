// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ACTION_TOAST_MS,
  FAILED_TOAST_MS,
  MAX_TOASTS,
  TOAST_MS,
  ToastProvider,
  useToast,
  type ToastTone,
} from "./toast";

function Trigger({ text, tone }: { text: string; tone?: ToastTone }) {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.show(text, { tone })}>
      {text}
    </button>
  );
}

const region = () => screen.getByTestId("toasts");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("toasts", () => {
  it("announces a toast in a polite region that's always there, then lets it go after about 3 s", () => {
    render(
      <ToastProvider>
        <Trigger text="Caption copied." tone="done" />
      </ToastProvider>,
    );
    // The live region exists before the first toast, so the first one is announced.
    expect(region().getAttribute("role")).toBe("status");
    expect(region().getAttribute("aria-live")).toBe("polite");
    expect(region().textContent).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Caption copied." }));
    expect(region().textContent).toBe("Caption copied.");
    // Quiet: no shadow, and its rise-in only plays when motion is allowed.
    const toast = region().firstElementChild as HTMLElement;
    expect(toast.className).not.toMatch(/shadow/);
    expect(toast.className).toContain("motion-safe:animate-rise-in");

    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1);
    });
    expect(region().textContent).toBe("Caption copied.");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(region().textContent).toBe("");
  });

  it("keeps a failure a little longer", () => {
    render(
      <ToastProvider>
        <Trigger text="Sharing didn't work." tone="failed" />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(region().textContent).toBe("Sharing didn't work.");
    act(() => {
      vi.advanceTimersByTime(FAILED_TOAST_MS - TOAST_MS);
    });
    expect(region().textContent).toBe("");
  });

  it("stacks a few, replaces a repeat and keeps one under the pointer", () => {
    render(
      <ToastProvider>
        {["One", "Two", "Three", "Four"].map((text) => (
          <Trigger key={text} text={text} />
        ))}
      </ToastProvider>,
    );
    const click = (name: string) =>
      fireEvent.click(screen.getByRole("button", { name }));
    click("One");
    click("Two");
    click("One");
    // "One" again replaces the first one: one stack, newest last.
    expect(
      Array.from(region().children).map((toast) => toast.textContent),
    ).toEqual(["Two", "One"]);
    click("Three");
    click("Four");
    expect(region().children).toHaveLength(MAX_TOASTS);
    expect(region().textContent).not.toContain("Two");

    // Hovering keeps it; leaving starts its time again.
    const last = region().lastElementChild as HTMLElement;
    fireEvent.mouseEnter(last);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS * 2);
    });
    expect(region().textContent).toBe("Four");
    fireEvent.mouseLeave(last);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(region().textContent).toBe("");
  });

  it("does nothing outside a provider", () => {
    render(<Trigger text="Nowhere" />);
    expect(() =>
      fireEvent.click(screen.getByRole("button", { name: "Nowhere" })),
    ).not.toThrow();
    expect(screen.queryByTestId("toasts")).toBeNull();
  });

  it("with a button stays long enough to reach it, and closes when it's pressed", () => {
    const onClick = vi.fn();
    function Save() {
      const toast = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            toast.show("Saved clip.mp4.", {
              action: { label: "Show", onClick },
            })
          }
        >
          Save
        </button>
      );
    }
    render(
      <ToastProvider>
        <Save />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() => {
      vi.advanceTimersByTime(ACTION_TOAST_MS - 1);
    });
    const button = screen.getByRole("button", { name: "Show" });

    // With the keyboard on it, it doesn't go away.
    fireEvent.focus(button);
    act(() => {
      vi.advanceTimersByTime(ACTION_TOAST_MS * 2);
    });
    expect(region().textContent).toContain("Saved clip.mp4.");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    expect(region().textContent).toBe("");
  });
});
