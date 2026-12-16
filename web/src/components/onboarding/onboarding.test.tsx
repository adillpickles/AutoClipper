// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import type {
  Health,
  JobListResponse,
  PreflightCheck,
  PreflightReport,
  SaveTwitchKeysRequest,
  ToolSetupStatus,
} from "@/lib/api/types";
import {
  ONBOARDING_STORAGE_KEY,
  onboardingDone,
  openOnboarding,
} from "@/lib/onboarding";

import { Onboarding, OnboardingLayer, onboardingSteps } from "./onboarding";
import type { OnboardingStepContext } from "./steps";

const IDLE_SETUP: ToolSetupStatus = {
  state: "idle",
  items: [],
  error: null,
  started_at: null,
  updated_at: "2026-12-15T00:00:00Z",
  finished_at: null,
};

function check(name: string, status: PreflightCheck["status"]): PreflightCheck {
  return {
    name,
    label: name,
    status,
    message: `${name} ${status}`,
    fix: status === "ok" ? null : `fix ${name}`,
    source: null,
  };
}

function report(...checks: PreflightCheck[]): PreflightReport {
  return {
    status: checks.some((c) => c.status === "fail") ? "fail" : "ok",
    checks,
  };
}

const FRESH = report(
  check("ffmpeg", "fail"),
  check("twitch_downloader", "fail"),
  check("captions", "ok"),
  check("twitch_credentials", "fail"),
);

const state = vi.hoisted(() => ({
  browserOnly: false,
  jobRunner: "pipeline" as "pipeline" | "mock",
  libraryTotal: 0,
  push: vi.fn<(href: string) => void>(),
  getPreflight: vi.fn<() => Promise<PreflightReport>>(),
  startToolSetup: vi.fn(),
  saveTwitchKeys:
    vi.fn<(r: SaveTwitchKeysRequest) => Promise<PreflightReport>>(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.push }),
}));

vi.mock("@/lib/api/mode", () => ({
  isMockMode: () => state.browserOnly,
  isSampleMode: () => false,
}));

vi.mock("@/lib/api/client", () => ({
  isMockMode: () => state.browserOnly,
  getApiClient: () => ({
    getHealth: async () => ({ job_runner: state.jobRunner }) as Health,
    listJobs: async () =>
      ({ items: [], total: state.libraryTotal }) as unknown as JobListResponse,
    getPreflight: state.getPreflight,
    getToolSetup: async () => IDLE_SETUP,
    startToolSetup: state.startToolSetup,
    saveTwitchKeys: state.saveTwitchKeys,
  }),
  requestErrorMessage: (error: unknown) =>
    error instanceof ApiRequestError ? error.error.message : "unreachable",
}));

function welcome() {
  return screen.queryByRole("heading", { name: "Welcome to AutoClipper" });
}

describe("OnboardingLayer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    state.getPreflight.mockResolvedValue(FRESH);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    state.browserOnly = false;
    state.jobRunner = "pipeline";
    state.libraryTotal = 0;
  });

  it("shows once on a fresh install, and not again after it's closed", async () => {
    const first = render(<OnboardingLayer />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(welcome()).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("done");
    first.unmount();

    // The next launch: the same checks, but it was closed before.
    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is dismissed with Escape or Skip setup, remembered either way", async () => {
    const view = render(<OnboardingLayer />);
    await screen.findByRole("dialog");
    // Let the dialog's effects (its Escape listener) attach before pressing the key.
    await act(async () => {});
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onboardingDone()).toBe(true);
    view.unmount();

    window.localStorage.clear();
    render(<OnboardingLayer />);
    fireEvent.click(await screen.findByRole("button", { name: "Skip setup" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onboardingDone()).toBe(true);
  });

  it.each([
    ["the library already has analyses", () => (state.libraryTotal = 3)],
    ["the server runs mock jobs", () => (state.jobRunner = "mock")],
    [
      "the browser answers itself (mock mode)",
      () => (state.browserOnly = true),
    ],
  ])("doesn't open by itself when %s", async (_why, arrange) => {
    arrange();
    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reopens from the first step when Settings asks, even after it was closed", async () => {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, "done");
    render(<OnboardingLayer />);
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();

    act(() => openOnboarding());
    expect(welcome()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
    expect(screen.getByTestId("onboarding").dataset.step).toBe("tools");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => openOnboarding());
    expect(screen.getByTestId("onboarding").dataset.step).toBe("welcome");
  });
});

describe("Onboarding steps", () => {
  beforeEach(() => {
    window.localStorage.clear();
    state.getPreflight.mockResolvedValue(FRESH);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("walks tools, Twitch keys and the first clips", async () => {
    const onClose = vi.fn();
    state.startToolSetup.mockResolvedValue({
      setup: { ...IDLE_SETUP, state: "running" },
      started: true,
    });
    state.saveTwitchKeys.mockResolvedValue(
      report(
        check("ffmpeg", "fail"),
        check("twitch_downloader", "fail"),
        check("twitch_credentials", "ok"),
      ),
    );
    render(<Onboarding onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
    // Tools: both are missing, so one button downloads them.
    fireEvent.click(
      await screen.findByRole("button", { name: "Download tools" }),
    );
    expect(state.startToolSetup).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));

    // Twitch: optional, checked with Twitch before it counts.
    expect(
      screen.getByRole("heading", { name: "Connect Twitch" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip for now" })).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save and check" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Client ID"), {
      target: { value: "  abc123 " },
    });
    fireEvent.change(screen.getByLabelText("Client Secret"), {
      target: { value: "sec456" },
    });
    fireEvent.click(save);
    expect(await screen.findByTestId("twitch-connected")).toBeTruthy();
    expect(state.saveTwitchKeys).toHaveBeenCalledWith({
      client_id: "abc123",
      client_secret: "sec456",
    });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    // Last: where things are, and the way to start.
    expect(
      screen.getByRole("heading", { name: "Make your first clips" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Paste a link" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(state.push).toHaveBeenCalledWith("/");
  });

  it("shows Twitch's answer when it refuses the keys, and keeps the form", async () => {
    state.saveTwitchKeys.mockRejectedValue(
      new ApiRequestError(422, {
        code: "twitch_keys_rejected",
        message: "Twitch didn't accept these keys.",
        details: { reason: "rejected" },
      }),
    );
    render(<Onboarding onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    fireEvent.change(screen.getByLabelText("Client ID"), {
      target: { value: "abc" },
    });
    fireEvent.change(screen.getByLabelText("Client Secret"), {
      target: { value: "bad" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and check" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Twitch didn't accept these keys.",
    );
    expect(screen.queryByTestId("twitch-connected")).toBeNull();
  });

  it("says the tools are ready when nothing needs downloading", async () => {
    state.getPreflight.mockResolvedValue(
      report(check("ffmpeg", "ok"), check("twitch_downloader", "ok")),
    );
    render(<Onboarding onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));

    expect(
      await screen.findByRole("heading", { name: "Your tools are ready" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download tools" })).toBeNull();
  });

  it("puts optional steps (the AI slot) after Twitch and before the last step", async () => {
    function ExtraStep({ next, titleId }: OnboardingStepContext) {
      return (
        <div>
          <h2 id={titleId}>Extra step</h2>
          <button type="button" onClick={next}>
            Skip extra
          </button>
        </div>
      );
    }
    const steps = onboardingSteps([
      { id: "extra", label: "Extra", Component: ExtraStep },
    ]);
    expect(steps.map((s) => s.id)).toEqual([
      "welcome",
      "tools",
      "twitch",
      "extra",
      "first-clips",
    ]);
    // Empty by default: no optional steps ship yet.
    expect(onboardingSteps().map((s) => s.id)).toEqual([
      "welcome",
      "tools",
      "twitch",
      "first-clips",
    ]);

    render(<Onboarding onClose={() => {}} steps={steps} />);
    fireEvent.click(screen.getByRole("button", { name: "Get started" }));
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(screen.getByRole("heading", { name: "Extra step" })).toBeTruthy();
    expect(screen.getByRole("dialog").getAttribute("aria-labelledby")).toBe(
      screen.getByRole("heading", { name: "Extra step" }).id,
    );
    fireEvent.click(screen.getByRole("button", { name: "Skip extra" }));
    await waitFor(() =>
      expect(screen.getByTestId("onboarding").dataset.step).toBe("first-clips"),
    );
  });
});
