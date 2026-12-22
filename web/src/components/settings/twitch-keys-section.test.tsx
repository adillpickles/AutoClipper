// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PREFLIGHT_CHANGED_EVENT } from "@/components/shell/use-preflight-setup";
import { ApiRequestError } from "@/lib/api/errors";
import type {
  PreflightCheck,
  PreflightReport,
  SaveTwitchKeysRequest,
} from "@/lib/api/types";

import { TwitchKeysSection } from "./twitch-keys-section";

const state = vi.hoisted(() => ({
  getPreflight: vi.fn<() => Promise<PreflightReport>>(),
  saveTwitchKeys:
    vi.fn<(body: SaveTwitchKeysRequest) => Promise<PreflightReport>>(),
}));

vi.mock("@/lib/api/client", () => ({
  getApiClient: () => ({
    getPreflight: state.getPreflight,
    saveTwitchKeys: state.saveTwitchKeys,
  }),
  requestErrorMessage: (error: unknown) =>
    error instanceof ApiRequestError
      ? error.error.message
      : "Can't reach the server. Check that AutoClipper is running, then try again.",
}));

function twitchReport(status: PreflightCheck["status"]): PreflightReport {
  return {
    status: status === "ok" ? "ok" : "warn",
    checks: [
      {
        name: "twitch_credentials",
        label: "Twitch API credentials",
        status,
        message: status === "ok" ? "ok" : "missing",
        fix: status === "ok" ? null : "fix",
        source: null,
      },
    ],
  };
}

describe("TwitchKeysSection", () => {
  beforeEach(() => {
    state.getPreflight.mockResolvedValue(twitchReport("warn"));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the form when keys are missing, saves them, clears the secret and notifies the top bar", async () => {
    const changed = vi.fn();
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    state.saveTwitchKeys.mockResolvedValue(twitchReport("ok"));
    try {
      render(<TwitchKeysSection />);
      expect(await screen.findByTestId("twitch-keys-form")).toBeTruthy();

      fireEvent.change(screen.getByLabelText("Client ID"), {
        target: { value: "  myclient123  " },
      });
      fireEvent.change(screen.getByLabelText("Client Secret"), {
        target: { value: "mysecret456" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save and check" }));

      expect(
        await screen.findByText("Saved. AutoClipper is using your new keys."),
      ).toBeTruthy();
      expect(state.saveTwitchKeys).toHaveBeenCalledWith({
        client_id: "myclient123",
        client_secret: "mysecret456",
      });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    }
  });

  it("shows a saved state with Change keys and lets the user keep current keys", async () => {
    state.getPreflight.mockResolvedValue(twitchReport("ok"));
    render(<TwitchKeysSection />);

    expect(await screen.findByText("Your Twitch keys are set.")).toBeTruthy();
    expect(screen.queryByTestId("twitch-keys-form")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Change keys" }));
    expect(screen.getByTestId("twitch-keys-form")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Keep the current keys" }),
    );
    expect(screen.getByText("Your Twitch keys are set.")).toBeTruthy();
    expect(state.saveTwitchKeys).not.toHaveBeenCalled();
  });

  it("still shows the form when preflight fails to load", async () => {
    state.getPreflight.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<TwitchKeysSection />);

    expect(await screen.findByTestId("twitch-keys-form")).toBeTruthy();
  });

  it("shows the error, marks fields invalid, keeps the form and does not notify on failure", async () => {
    const changed = vi.fn();
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    state.saveTwitchKeys.mockRejectedValue(
      new ApiRequestError(422, {
        code: "twitch_keys_rejected",
        message: "Twitch didn't accept these keys.",
        details: { reason: "rejected" },
      }),
    );
    try {
      render(<TwitchKeysSection />);
      await screen.findByTestId("twitch-keys-form");

      const idInput = screen.getByLabelText("Client ID");
      const secretInput = screen.getByLabelText("Client Secret");
      fireEvent.change(idInput, { target: { value: "abc" } });
      fireEvent.change(secretInput, { target: { value: "bad" } });
      fireEvent.click(screen.getByRole("button", { name: "Save and check" }));

      expect((await screen.findByRole("alert")).textContent).toBe(
        "Twitch didn't accept these keys.",
      );
      expect(idInput.getAttribute("aria-invalid")).toBe("true");
      expect(secretInput.getAttribute("aria-invalid")).toBe("true");
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(PREFLIGHT_CHANGED_EVENT, changed);
    }
  });

  it("prevents double submits while checking with Twitch and clears secret when form stays open", async () => {
    let finish!: (report: PreflightReport) => void;
    state.saveTwitchKeys.mockImplementation(
      () =>
        new Promise<PreflightReport>((resolve) => {
          finish = resolve;
        }),
    );
    render(<TwitchKeysSection />);
    await screen.findByTestId("twitch-keys-form");

    const idInput = screen.getByLabelText<HTMLInputElement>("Client ID");
    const secretInput =
      screen.getByLabelText<HTMLInputElement>("Client Secret");
    fireEvent.change(idInput, { target: { value: "abc" } });
    fireEvent.change(secretInput, { target: { value: "sec" } });
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: "Save and check",
    });
    fireEvent.click(submit);
    fireEvent.click(submit);

    expect(state.saveTwitchKeys).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "Checking with Twitch…",
      }).disabled,
    ).toBe(true);

    finish(twitchReport("warn"));
    await waitFor(() => expect(secretInput.value).toBe(""));
    expect(
      screen.queryByText("Saved. AutoClipper is using your new keys."),
    ).toBeNull();
  });
});
