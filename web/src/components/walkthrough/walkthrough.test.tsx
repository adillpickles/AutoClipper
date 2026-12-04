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

import type { WalkthroughLocation, WalkthroughStep } from "./model";
import { useWalkthrough, visibleElement, Walkthrough } from "./walkthrough";

const HOME: WalkthroughLocation = { pathname: "/", search: "" };

function Harness({
  steps,
  location = HOME,
  onTwo,
  storageKey,
}: {
  steps: readonly WalkthroughStep[];
  location?: WalkthroughLocation;
  onTwo?: () => void;
  storageKey?: string;
}) {
  const [state, dispatch] = useWalkthrough(steps, { storageKey });
  return (
    <>
      <button type="button" onClick={() => dispatch({ type: "start" })}>
        Start
      </button>
      <button type="button" onClick={() => dispatch({ type: "restart" })}>
        Restart
      </button>
      <p data-testid="status">
        {state.status}:{state.index}
      </p>
      <div id="one">The first thing</div>
      <button id="two" type="button" onClick={onTwo}>
        The second thing
      </button>
      <div id="hidden" data-hidden="">
        Not on screen
      </div>
      <Walkthrough
        steps={steps}
        state={state}
        dispatch={dispatch}
        location={location}
        label="Tour"
      />
    </>
  );
}

const STEPS: readonly WalkthroughStep[] = [
  { id: "a", target: "#one", title: "First", body: "About the first." },
  { id: "b", target: "#two", title: "Second", body: "About the second." },
  { id: "c", title: "Last", body: "All done." },
];

const card = () =>
  document.querySelector<HTMLElement>("[data-walkthrough-card]");
const ring = () => document.querySelector("[data-walkthrough-ring]");
const status = () => screen.getByTestId("status").textContent;

beforeEach(() => {
  // jsdom lays nothing out: every element gets a box, except those marked hidden (as a page
  // Next keeps hidden would be).
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const size = this.hasAttribute("data-hidden") ? 0 : 40;
      return {
        top: 100,
        left: 100,
        width: size * 2,
        height: size,
        bottom: 100 + size,
        right: 100 + size * 2,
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
  window.sessionStorage.clear();
});

describe("Walkthrough", () => {
  it("shows the steps in order, then finishes", async () => {
    render(<Harness steps={STEPS} />);
    expect(card()).toBeNull();
    fireEvent.click(screen.getByText("Start"));

    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
    expect(screen.getByText("Step 1 of 3")).toBeTruthy();
    expect(ring()).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { name: "Second" })).toBeTruthy();
    expect(screen.getByText("Step 2 of 3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByRole("heading", { name: "Last" })).toBeTruthy();
    // The last step has no target: no ring, and Done instead of Next.
    expect(ring()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(card()).toBeNull();
    expect(status()).toBe("finished:2");
  });

  it("takes focus to each step's card, and Escape there skips the tour", async () => {
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    render(<Harness steps={STEPS} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    await waitFor(() => expect(document.activeElement).toBe(card()));

    fireEvent.keyDown(card()!, { key: "Escape" });
    expect(card()).toBeNull();
    expect(status()).toBe("skipped:0");
    // Escape went no further (a dialog behind the card stays open).
    expect(outside).not.toHaveBeenCalled();
    window.removeEventListener("keydown", outside);
  });

  it("steps with the arrow keys and skips with its close button", async () => {
    render(<Harness steps={STEPS} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    fireEvent.keyDown(card()!, { key: "ArrowRight" });
    expect(await screen.findByRole("heading", { name: "Second" })).toBeTruthy();
    fireEvent.keyDown(card()!, { key: "ArrowLeft" });
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip the tour" }));
    expect(card()).toBeNull();
    expect(status()).toBe("skipped:0");
  });

  it("restarts at the first step", async () => {
    render(<Harness steps={STEPS} />);
    fireEvent.click(screen.getByText("Start"));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Second" });
    fireEvent.click(screen.getByRole("button", { name: "Skip the tour" }));
    expect(card()).toBeNull();

    fireEvent.click(screen.getByText("Restart"));
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
    expect(status()).toBe("running:0");
  });

  it("shows a step whose target never comes in the middle, without a ring", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "gone",
        target: "#nowhere",
        title: "Missing",
        body: "",
        waitMs: 30,
      },
      ...STEPS,
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    // Nothing while it waits for the target...
    expect(card()).toBeNull();
    // ...then the card, on its own.
    expect(
      await screen.findByRole("heading", { name: "Missing" }),
    ).toBeTruthy();
    expect(ring()).toBeNull();
  });

  it("skips a step whose target never comes when it says so", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "gone",
        target: "#nowhere",
        title: "Missing",
        body: "",
        waitMs: 30,
        ifMissing: "skip",
      },
      ...STEPS,
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    expect(await screen.findByRole("heading", { name: "First" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Missing" })).toBeNull();
    expect(status()).toBe("running:1");
  });

  it("doesn't point at a match that isn't on screen", async () => {
    expect(visibleElement("#hidden")).toBeNull();
    render(<Harness steps={STEPS} />);
    expect(visibleElement("#hidden")).toBeNull();
    expect(visibleElement("#one")?.id).toBe("one");
    expect(visibleElement("[bad selector")).toBeNull();
  });

  it("moves on when the visitor does the step's thing", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "click-two",
        target: "#two",
        title: "Press it",
        body: "",
        advanceOn: { kind: "dom", event: "click" },
      },
      {
        id: "go",
        target: "#one",
        title: "Go somewhere",
        body: "",
        advanceOn: {
          kind: "page",
          matches: (location) => location.pathname === "/there",
        },
      },
      { id: "end", title: "End", body: "" },
    ];
    const { rerender } = render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Press it" });

    fireEvent.click(screen.getByText("The second thing"));
    expect(
      await screen.findByRole("heading", { name: "Go somewhere" }),
    ).toBeTruthy();

    rerender(
      <Harness steps={steps} location={{ pathname: "/there", search: "" }} />,
    );
    expect(await screen.findByRole("heading", { name: "End" })).toBeTruthy();
  });

  it("clicks the target with Next when the step says so", async () => {
    const onTwo = vi.fn();
    const steps: WalkthroughStep[] = [
      {
        id: "open",
        target: "#two",
        title: "Open it",
        body: "",
        nextClicks: true,
      },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} onTwo={onTwo} />);
    fireEvent.click(screen.getByText("Start"));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(onTwo).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", { name: "End" })).toBeTruthy();
  });

  it("keeps its place across a reload with a storage key", async () => {
    const { unmount } = render(
      <Harness steps={STEPS} storageKey="test.tour" />,
    );
    fireEvent.click(screen.getByText("Start"));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Second" });
    unmount();

    render(<Harness steps={STEPS} storageKey="test.tour" />);
    expect(await screen.findByRole("heading", { name: "Second" })).toBeTruthy();
    await act(async () => {});
  });
});
