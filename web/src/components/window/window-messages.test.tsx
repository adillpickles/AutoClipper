// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/ui/toast";
import { WINDOW_MESSAGE_EVENT, type WindowMessage } from "@/lib/app-window";

import { WindowMessages } from "./window-messages";

const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

/** What AppDelegate.tellPage in packaging/macos does. */
function tell(message: WindowMessage) {
  act(() => {
    dispatchEvent(new CustomEvent(WINDOW_MESSAGE_EVENT, { detail: message }));
  });
}

beforeEach(() => push.mockReset());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what the Mac window asks of the page", () => {
  it("opens a menu item's page, but not from under the welcome", () => {
    const { rerender } = render(<WindowMessages />);
    tell({ type: "open", path: "/settings" });
    expect(push).toHaveBeenCalledExactlyOnceWith("/settings");

    rerender(
      <>
        <div data-testid="onboarding" />
        <WindowMessages />
      </>,
    );
    tell({ type: "open", path: "/how-it-works" });
    expect(push).toHaveBeenCalledOnce();
  });

  it("says where a download went, and shows it in Finder", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("webkit", { messageHandlers: { window: { postMessage } } });
    render(
      <ToastProvider>
        <WindowMessages />
      </ToastProvider>,
    );
    tell({ type: "saved", name: "clip 2.mp4", folder: "Downloads", id: 4 });
    expect(screen.getByRole("status").textContent).toContain(
      "Saved clip 2.mp4 to Downloads.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ reveal: 4 });
  });
});
