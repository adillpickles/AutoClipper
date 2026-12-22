// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SAMPLE_TOUR_EVENT, SAMPLE_TOUR_STATE_KEY } from "@/lib/sample-mode";

const state = vi.hoisted(() => ({
  pathname: "/",
  search: new URLSearchParams(),
  push: vi.fn(),
  replace: vi.fn(),
  listJobs: vi.fn(),
  loadSampleCuration: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useSearchParams: () => state.search,
  useRouter: () => ({ push: state.push, replace: state.replace }),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({ listJobs: state.listJobs }),
  };
});

vi.mock("@/lib/api/sample", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/sample")>(
      "@/lib/api/sample",
    );
  return { ...actual, loadSampleCuration: state.loadSampleCuration };
});

const SEEN_KEY = "autoclipper.sample-tour.seen";
const CONTEXT_KEY = "autoclipper.sample-tour.context";

function go(pathname: string, search = "") {
  state.pathname = pathname;
  state.search = new URLSearchParams(search);
  window.history.replaceState({}, "", pathname + (search ? `?${search}` : ""));
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  window.sessionStorage.clear();
  go("/");
  state.push.mockReset();
  state.replace.mockReset();
  state.listJobs.mockReset();
  state.loadSampleCuration.mockReset();
  state.listJobs.mockResolvedValue({
    items: [{ job_id: "job_1" }, { job_id: "job_2" }],
  });
  state.loadSampleCuration.mockResolvedValue({
    job: null,
    tourCandidateId: "c004",
    tourRank: 2,
    totalHidden: 1,
    totalHiddenForLanguage: 0,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return {
        top: 100,
        left: 100,
        width: 80,
        height: 40,
        bottom: 140,
        right: 180,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      } as DOMRect;
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  go("/");
});

describe("SampleTour", () => {
  it("offers the tour on a first visit, keeps a bar after Maybe later, and starts the tour on Take the tour", async () => {
    const { SampleTour } = await import("./sample-tour");
    const page = (
      <>
        <div data-tour-candidate="c004">clip</div>
        <SampleTour />
      </>
    );
    const view = render(page);
    expect(screen.queryByRole("dialog")).toBeNull();

    const welcome = await screen.findByRole(
      "dialog",
      { name: /quick tour/i },
      { timeout: 2000 },
    );
    fireEvent.click(
      within(welcome).getByRole("button", { name: "Maybe later" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.localStorage.getItem(SEEN_KEY)).toBe("later");

    const banner = screen.getByRole("region", { name: "Tour" });
    expect(banner.textContent).toContain("New here?");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Take the tour" }),
    );
    expect(state.replace).toHaveBeenCalledWith("/jobs/job_1/results");
    expect(window.localStorage.getItem(SEEN_KEY)).toBe("1");
    expect(screen.queryByRole("region", { name: "Tour" })).toBeNull();

    // On the results page the tour opens on clip #2 and waits for it to be opened.
    go("/jobs/job_1/results");
    view.rerender(page);
    expect(
      await screen.findByRole("heading", {
        name: "This stream's top moments",
      }),
    ).toBeTruthy();
    expect(screen.getByText(/Open clip #2\./)).toBeTruthy();
    expect(screen.getByText("Step 1 of 7")).toBeTruthy();
    const next = screen.getByRole<HTMLButtonElement>("button", {
      name: "Next",
    });
    expect(next.disabled).toBe(true);
    expect(screen.getByText("Open the clip to continue")).toBeTruthy();
    expect(state.loadSampleCuration).toHaveBeenCalledWith("job_1");
  });

  it("sends a link to an analysis outside the sample to the Library, offering the tour there", async () => {
    const { SampleTour } = await import("./sample-tour");
    go("/jobs/old_job/results");
    const view = render(<SampleTour />);
    await waitFor(() =>
      expect(state.replace).toHaveBeenCalledWith("/library?tour=1"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    go("/library", "tour=1");
    view.rerender(<SampleTour />);
    const welcome = await screen.findByRole(
      "dialog",
      { name: /quick tour/i },
      { timeout: 2000 },
    );
    // The tour parameter is dropped once it has been answered.
    expect(window.location.search).toBe("");
    fireEvent.click(
      within(welcome).getByRole("button", { name: "Maybe later" }),
    );
    expect(window.localStorage.getItem(SEEN_KEY)).toBe("later");
    expect(screen.getByRole("region", { name: "Tour" })).toBeTruthy();
    expect(state.loadSampleCuration).not.toHaveBeenCalled();
  });

  it("restarts from Settings once the sample's list has loaded, adding a history entry", async () => {
    const { SampleTour } = await import("./sample-tour");
    let resolveJobs: (value: {
      items: { job_id: string }[];
    }) => void = () => {};
    state.listJobs.mockReturnValue(
      new Promise((resolve) => {
        resolveJobs = resolve;
      }),
    );
    go("/settings");
    render(<SampleTour />);
    fireEvent(window, new CustomEvent(SAMPLE_TOUR_EVENT));
    expect(state.push).not.toHaveBeenCalled();
    expect(state.replace).not.toHaveBeenCalled();

    resolveJobs({ items: [{ job_id: "job_1" }] });
    await waitFor(() =>
      expect(state.push).toHaveBeenCalledWith("/jobs/job_1/results"),
    );
    expect(state.replace).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(SEEN_KEY)).toBe("1");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets a visitor dismiss the Maybe later bar for good", async () => {
    window.localStorage.setItem(SEEN_KEY, "later");
    const { SampleTour } = await import("./sample-tour");
    render(<SampleTour />);
    const banner = screen.getByRole("region", { name: "Tour" });
    expect(banner.textContent).toContain("A quick tour shows how it works.");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("region", { name: "Tour" })).toBeNull();
    expect(window.localStorage.getItem(SEEN_KEY)).toBe("dismissed");
  });

  it("hides the Maybe later bar on pages without the top bar", async () => {
    window.localStorage.setItem(SEEN_KEY, "later");
    const { SampleTour } = await import("./sample-tour");
    go("/new");
    render(<SampleTour />);
    expect(screen.queryByRole("region", { name: "Tour" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.replace).not.toHaveBeenCalled();
  });

  it("reconciles a reloaded tour back to the results step when the clip pop-up is closed", async () => {
    window.sessionStorage.setItem(
      CONTEXT_KEY,
      JSON.stringify({ jobId: "job_1", candidateId: "c004", rank: 2 }),
    );
    window.sessionStorage.setItem(
      SAMPLE_TOUR_STATE_KEY,
      JSON.stringify({ status: "running", index: 3 }),
    );
    const { SampleTour } = await import("./sample-tour");
    go("/jobs/job_1/results");
    render(
      <>
        <div data-tour-candidate="c004">clip</div>
        <SampleTour />
      </>,
    );
    expect(
      await screen.findByRole("heading", {
        name: "This stream's top moments",
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Open the editor" }),
    ).toBeNull();
    expect(screen.getByText("Step 1 of 7")).toBeTruthy();
    await waitFor(() =>
      expect(
        JSON.parse(
          window.sessionStorage.getItem(SAMPLE_TOUR_STATE_KEY) ?? "{}",
        ),
      ).toMatchObject({ status: "running", index: 0 }),
    );
  });

  it("opens the tour clip in place from the List view and moves on to Why it was picked", async () => {
    window.sessionStorage.setItem(
      CONTEXT_KEY,
      JSON.stringify({ jobId: "job_1", candidateId: "c004", rank: 2 }),
    );
    window.sessionStorage.setItem(
      SAMPLE_TOUR_STATE_KEY,
      JSON.stringify({ status: "running", index: 0 }),
    );
    const { SampleTour } = await import("./sample-tour");
    go("/jobs/job_1/results");
    render(
      <>
        <div data-testid="clip-row" data-tour-candidate="c004">
          clip
        </div>
        <div data-tour="clip-why">why</div>
        <SampleTour />
      </>,
    );
    expect(
      await screen.findByRole("heading", {
        name: "This stream's top moments",
      }),
    ).toBeTruthy();
    const next = () =>
      screen.getByRole<HTMLButtonElement>("button", { name: "Next" });
    await waitFor(() => expect(next().disabled).toBe(false));
    expect(screen.queryByText("Open the clip to continue")).toBeNull();

    fireEvent.click(next());
    expect(window.location.search).toBe("?clip=c004");
    expect(
      await screen.findByRole("heading", { name: "Why it was picked" }),
    ).toBeTruthy();
    expect(screen.getByText("Step 2 of 7")).toBeTruthy();
  });
});
