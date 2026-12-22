// @vitest-environment jsdom

import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Dialog, DialogHeader } from "@/components/ui/dialog";
import {
  REST_MS,
  type WalkthroughLocation,
  type WalkthroughStep,
} from "./model";
import {
  useWalkthrough,
  visibleElement,
  Walkthrough,
  type WalkthroughProps,
} from "./walkthrough";

const HOME: WalkthroughLocation = { pathname: "/", search: "" };

// A step a trigger moves on rests about a second first (REST_MS), so allow for it.
configure({ asyncUtilTimeout: 3000 });

function Harness({
  steps,
  location = HOME,
  onTwo,
  storageKey,
  celebrate,
  finish,
}: {
  steps: readonly WalkthroughStep[];
  location?: WalkthroughLocation;
  onTwo?: () => void;
  storageKey?: string;
  celebrate?: boolean;
  finish?: Pick<
    WalkthroughProps,
    "finishLabel" | "finishSecondary" | "finishExtra" | "finishBack" | "onNext"
  >;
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
        celebrate={celebrate}
        {...finish}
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

  it("dims the page around the target, and the whole page for a step without one", async () => {
    render(<Harness steps={STEPS} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    const spot = document.querySelector<HTMLElement>(
      "[data-walkthrough-spotlight]",
    );
    expect(spot).not.toBeNull();
    // The hole sits on the target (100, 100) with the ring's gap around it.
    expect(spot!.style.top).toBe("94px");
    expect(spot!.style.width).toBe("92px");
    expect(spot!.className).toContain("pointer-events-none");
    // The keys that step it are shown.
    expect(card()!.querySelectorAll("kbd")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Last" });
    const whole = document.querySelector<HTMLElement>(
      "[data-walkthrough-spotlight]",
    );
    // No target: the hole closes to nothing in the middle, so the whole page dims.
    expect(whole!.style.width).toBe("0px");
    expect(whole!.style.height).toBe("0px");
    expect(card()!.querySelectorAll("kbd")).toHaveLength(2);
  });

  it("keeps Next off on an action step until it's done, and shows the done text", async () => {
    let finished = false;
    const steps: WalkthroughStep[] = [
      {
        id: "act",
        target: "#two",
        title: "Press it",
        body: "Go on.",
        action: {
          hint: "Press it to continue",
          doneOn: { kind: "dom", event: "click", selector: "#two" },
        },
      },
      {
        id: "poll",
        target: "#one",
        title: "Wait for it",
        body: "Soon.",
        action: {
          hint: "Wait to continue",
          isDone: () => finished,
          doneTitle: "It's ready",
        },
      },
      { id: "end", title: "End", body: "Bye." },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Press it" });
    const next = () =>
      screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(next().disabled).toBe(true);
    expect(screen.getByText("Press it to continue")).toBeTruthy();
    expect(ring()!.hasAttribute("data-pulse")).toBe(true);
    // Neither Next nor the arrow key moves past it.
    fireEvent.keyDown(card()!, { key: "ArrowRight" });
    expect(status()).toBe("running:0");

    // Doing the thing unlocks Next without moving on.
    fireEvent.click(document.getElementById("two")!);
    await waitFor(() => expect(next().disabled).toBe(false));
    expect(status()).toBe("running:0");
    expect(ring()!.hasAttribute("data-pulse")).toBe(false);
    fireEvent.click(next());
    await screen.findByRole("heading", { name: "Wait for it" });
    expect(next().disabled).toBe(true);

    finished = true;
    expect(
      await screen.findByRole("heading", { name: "It's ready" }),
    ).toBeTruthy();
    expect(next().disabled).toBe(false);

    // Back to a step already done keeps it done; Skip always works.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("heading", { name: "Press it" });
    expect(next().disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Skip the tour" }));
    expect(status()).toBe("skipped:0");
  });

  it("steps with ← → from a plain control the step points at, never past a waiting step", async () => {
    let ready = false;
    const steps: readonly WalkthroughStep[] = [
      { id: "a", target: "#one", title: "First", body: "About the first." },
      {
        id: "b",
        target: "#two",
        title: "Second",
        body: "About the second.",
        action: { hint: "Wait to continue", isDone: () => ready },
      },
      { id: "c", title: "Last", body: "All done." },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Second" });

    // Focus on the highlighted button: → waits with the step, ← goes back.
    const two = document.getElementById("two")!;
    two.focus();
    fireEvent.keyDown(two, { key: "ArrowRight" });
    expect(status()).toBe("running:1");
    ready = true;
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Next" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    two.focus();
    fireEvent.keyDown(two, { key: "ArrowRight" });
    expect(status()).toBe("running:2");

    // Focus elsewhere on the page keeps its arrow keys.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("heading", { name: "Second" });
    const start = screen.getByText("Start");
    start.focus();
    fireEvent.keyDown(start, { key: "ArrowLeft" });
    expect(status()).toBe("running:1");
    two.focus();
    fireEvent.keyDown(two, { key: "ArrowLeft" });
    expect(status()).toBe("running:0");
  });

  it("tries a step's targets in order", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "list",
        target: ["#hidden", "#missing", "#two"],
        title: "Somewhere",
        body: "Here.",
      },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Somewhere" });
    expect(ring()).not.toBeNull();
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

  it("keeps the current card with a calm progress cue after the visitor does the thing, then shows the next step", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "click-two",
        target: "#two",
        title: "Press it",
        body: "",
        advanceOn: { kind: "dom", event: "click" },
      },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Press it" });

    const pressed = Date.now();
    // As a browser does, pressing the button focuses it.
    const second = screen.getByText("The second thing");
    second.focus();
    fireEvent.click(second);
    // The card stays on the step the visitor just did, readable and pressable, with a thin pause
    // fill across its bottom. Nothing shimmers, and the next card is not shown yet.
    await waitFor(() =>
      expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull(),
    );
    expect(status()).toBe("running:0");
    expect(card()!.getAttribute("data-walkthrough-step")).toBe("click-two");
    expect(card()!.hasAttribute("aria-hidden")).toBe(false);
    expect(card()!.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("heading", { name: "Press it" })).toBeTruthy();
    const fill = card()!.querySelector<HTMLElement>(
      "[data-walkthrough-pause-fill]",
    )!;
    expect(fill.className).toContain("motion-safe:animate-tour-pause");
    expect(fill.className).toContain("motion-reduce:animate-none");
    expect(fill.style.animationDuration).toBe(`${REST_MS}ms`);
    expect(card()!.querySelector('[class*="animate-sheen"]')).toBeNull();
    expect(card()!.querySelector("[data-walkthrough-skeleton]")).toBeNull();
    expect(screen.queryByRole("heading", { name: "End" })).toBeNull();
    // The pause leaves focus where the visitor put it.
    expect(document.activeElement).toBe(second);

    // Then the next step's text fades in, in the same card, which takes focus.
    await screen.findByRole("heading", { name: "End" });
    expect(Date.now() - pressed).toBeGreaterThanOrEqual(REST_MS - 50);
    expect(status()).toBe("running:1");
    expect(card()!.querySelector("[data-walkthrough-pause]")).toBeNull();
    expect(card()!.querySelector("h2")!.className).toContain(
      "animate-tour-text-in",
    );
    await waitFor(() => expect(document.activeElement).toBe(card()));
  });

  it("ticks the step off while it rests instead of asking for it again", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "click-two",
        target: "#two",
        title: "Press it",
        body: "Press the button.",
        advanceOn: { kind: "dom", event: "click" },
      },
      { id: "end", title: "End", body: "All of it." },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByText("Press the button.");
    expect(card()!.querySelector("[data-walkthrough-tick]")).toBeNull();

    fireEvent.click(screen.getByText("The second thing"));
    await waitFor(() =>
      expect(card()!.querySelector("[data-walkthrough-tick]")).not.toBeNull(),
    );
    expect(screen.getByRole("heading", { name: "Press it" })).toBeTruthy();
    expect(screen.queryByText("Press the button.")).toBeNull();
    expect(screen.getByText("Done.")).toBeTruthy();

    // The next step is a fresh one: no tick.
    await screen.findByRole("heading", { name: "End" });
    expect(screen.getByText("All of it.")).toBeTruthy();
    expect(card()!.querySelector("[data-walkthrough-tick]")).toBeNull();
  });

  it("starts below an open dialog's Close button on a phone", async () => {
    const size = { width: window.innerWidth, height: window.innerHeight };
    const resize = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", {
        value: width,
        configurable: true,
      });
      Object.defineProperty(window, "innerHeight", {
        value: height,
        configurable: true,
      });
    };
    resize(375, 220);
    try {
      function DialogTour() {
        const steps: WalkthroughStep[] = [
          { id: "in-modal", target: "#clip-control", title: "Why", body: "" },
        ];
        const [state, dispatch] = useWalkthrough(steps);
        return (
          <>
            <button type="button" onClick={() => dispatch({ type: "start" })}>
              Start
            </button>
            <Dialog labelledBy="clip-h" onClose={() => undefined}>
              <DialogHeader
                titleId="clip-h"
                title="Clip"
                onClose={() => undefined}
              />
              <button id="clip-control" type="button">
                Download
              </button>
            </Dialog>
            <Walkthrough
              steps={steps}
              state={state}
              dispatch={dispatch}
              location={HOME}
              label="Tour"
            />
          </>
        );
      }
      render(<DialogTour />);
      fireEvent.click(screen.getByText("Start"));
      await screen.findByRole("heading", { name: "Why" });
      // Every element's box here ends at 140 px, so the card starts under that.
      await waitFor(() => expect(card()!.style.top).toBe("152px"));
      expect(card()!.style.bottom).toBe("");
    } finally {
      resize(size.width, size.height);
    }
  });

  it("advances when an advance trigger fires during a same-step pause", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "list",
        target: ["#swatch", "#two"],
        title: "List step",
        body: "",
        advanceOn: { kind: "dom", event: "click", selector: "#two" },
      },
      { id: "end", title: "End", body: "" },
    ];
    render(
      <>
        <Harness steps={steps} />
        <div id="swatch" data-hidden="" />
      </>,
    );
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "List step" });
    // Revealing the earlier selector (the Captions button opened the colour swatches, say) starts
    // the step's same-step pause.
    document.getElementById("swatch")!.removeAttribute("data-hidden");
    await waitFor(() =>
      expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull(),
    );
    // The visitor acts again within that pause: the trigger isn't swallowed.
    fireEvent.click(screen.getByText("The second thing"));
    expect(await screen.findByRole("heading", { name: "End" })).toBeTruthy();
    expect(status()).toBe("running:1");
  });

  it("unlocks Next and drops the stale hint during a gated step's pause", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "first",
        target: "#one",
        title: "First",
        body: "",
        action: { hint: "Do the first thing to continue" },
        advanceOn: { kind: "dom", event: "click" },
      },
      {
        id: "second",
        target: "#two",
        title: "Second",
        body: "",
        action: { hint: "Do the second thing to continue" },
        advanceOn: { kind: "dom", event: "click" },
      },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    const next = () =>
      screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(next().disabled).toBe(true);

    // The advance trigger fired: Next is unlocked now, the old hint is gone, and Next ends the
    // pause at once.
    fireEvent.click(document.getElementById("one")!);
    await waitFor(() =>
      expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull(),
    );
    expect(next().disabled).toBe(false);
    expect(screen.queryByText("Do the first thing to continue")).toBeNull();
    fireEvent.click(next());
    expect(await screen.findByRole("heading", { name: "Second" })).toBeTruthy();

    // ArrowRight on the card does the same on the next gated step's pause.
    fireEvent.click(document.getElementById("two")!);
    await waitFor(() =>
      expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull(),
    );
    expect(next().disabled).toBe(false);
    expect(screen.queryByText("Do the second thing to continue")).toBeNull();
    fireEvent.keyDown(card()!, { key: "ArrowRight" });
    expect(screen.getByRole("heading", { name: "End" })).toBeTruthy();
    expect(status()).toBe("running:2");
  });

  it("keeps a still pause fill instead of animating it under reduced motion", async () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const steps: WalkthroughStep[] = [
        {
          id: "click-two",
          target: "#two",
          title: "Press it",
          body: "",
          advanceOn: { kind: "dom", event: "click" },
        },
        { id: "end", title: "End", body: "" },
      ];
      render(<Harness steps={steps} />);
      fireEvent.click(screen.getByText("Start"));
      await screen.findByRole("heading", { name: "Press it" });

      const pressed = Date.now();
      fireEvent.click(screen.getByText("The second thing"));
      await waitFor(() =>
        expect(
          card()?.querySelector("[data-walkthrough-pause]"),
        ).not.toBeNull(),
      );
      const fill = card()!.querySelector<HTMLElement>(
        "[data-walkthrough-pause-fill]",
      )!;
      // The fill animation is gated off (the static bar stays) and nothing shimmers.
      expect(fill.className).toContain("motion-safe:animate-tour-pause");
      expect(fill.className).toContain("motion-reduce:animate-none");
      expect(card()!.querySelector('[class*="animate-sheen"]')).toBeNull();
      expect(screen.queryByRole("heading", { name: "End" })).toBeNull();

      // The timing is the same: the next step shows after the pause.
      await screen.findByRole("heading", { name: "End" });
      expect(Date.now() - pressed).toBeGreaterThanOrEqual(REST_MS - 50);
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("ends a pause at once when the visitor presses Next", async () => {
    const steps: WalkthroughStep[] = [
      {
        id: "click-two",
        target: "#two",
        title: "Press it",
        body: "",
        action: {
          hint: "Press it to continue",
          doneOn: { kind: "dom", event: "click" },
        },
        advanceOn: { kind: "dom", event: "click" },
      },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Press it" });
    fireEvent.click(screen.getByText("The second thing"));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Next" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "End" })).toBeTruthy();
    expect(status()).toBe("running:1");
  });

  it("keeps what the visitor watches lit while it rests, and ends the rest once it stops", async () => {
    let playing = true;
    const steps: WalkthroughStep[] = [
      {
        id: "play",
        target: "#two",
        title: "Play it",
        body: "",
        advanceOn: { kind: "dom", event: "click" },
        restAfter: {
          ms: 10_000,
          endsEarly: () => !playing,
          keepSpotlight: true,
        },
      },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Play it" });

    fireEvent.click(screen.getByText("The second thing"));
    await waitFor(() =>
      expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull(),
    );
    // The player stays lit (the hole sits on it); there's no ring over it, and the Play it card
    // stays with its pause fill while the next step waits.
    const spot = document.querySelector<HTMLElement>(
      "[data-walkthrough-spotlight]",
    );
    expect(spot).not.toBeNull();
    expect(spot!.style.top).toBe("94px");
    expect(ring()).toBeNull();
    expect(screen.getByRole("heading", { name: "Play it" })).toBeTruthy();
    const fill = card()!.querySelector<HTMLElement>(
      "[data-walkthrough-pause-fill]",
    )!;
    expect(fill.style.animationDuration).toBe("10000ms");

    await new Promise((resolve) => setTimeout(resolve, REST_MS + 300));
    expect(card()?.querySelector("[data-walkthrough-pause]")).not.toBeNull();
    expect(screen.queryByRole("heading", { name: "End" })).toBeNull();

    // They pause: the next step comes now, not after the whole ten seconds.
    playing = false;
    expect(await screen.findByRole("heading", { name: "End" })).toBeTruthy();
  });

  it("ends on the host's own buttons: its main action last, and no Back when it says so", async () => {
    const onNext = vi.fn();
    render(
      <Harness
        steps={STEPS}
        finish={{
          finishLabel: "Explore",
          finishSecondary: true,
          finishBack: false,
          finishExtra: <a href="/get">Get the app</a>,
          onNext,
        }}
      />,
    );
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Last" });
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    const explore = screen.getByRole("button", { name: "Explore" });
    const get = screen.getByRole("link", { name: "Get the app" });
    // The main action comes last, where the eye ends.
    expect(
      explore.compareDocumentPosition(get) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(explore);
    expect(onNext).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "c" }),
    );
    expect(status()).toBe("finished:2");
  });

  it("celebrates the last step, but not with reduced motion", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const confetti = () =>
      document.querySelector("[data-walkthrough-confetti]");
    const { unmount } = render(<Harness steps={STEPS} celebrate />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "First" });
    expect(confetti()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Last" });
    expect(confetti()).not.toBeNull();
    unmount();

    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      render(<Harness steps={STEPS} celebrate />);
      fireEvent.click(screen.getByText("Start"));
      await screen.findByRole("heading", { name: "First" });
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      fireEvent.click(await screen.findByRole("button", { name: "Next" }));
      await screen.findByRole("heading", { name: "Last" });
      expect(confetti()).toBeNull();
    } finally {
      window.matchMedia = matchMedia;
    }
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

  it("advances only once when nextClicks fires a matching synchronous trigger", async () => {
    const onTwo = vi.fn();
    const steps: WalkthroughStep[] = [
      {
        id: "open",
        target: "#two",
        title: "Open it",
        body: "",
        nextClicks: true,
        advanceOn: { kind: "dom", event: "click", selector: "#two" },
      },
      { id: "middle", target: "#one", title: "Middle", body: "" },
      { id: "end", title: "End", body: "" },
    ];
    render(<Harness steps={steps} onTwo={onTwo} />);
    fireEvent.click(screen.getByText("Start"));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(onTwo).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", { name: "Middle" })).toBeTruthy();
    expect(status()).toBe("running:1");
  });

  it("repositions a targetless card when the viewport resizes from desktop to phone", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 900,
      configurable: true,
    });
    const steps: WalkthroughStep[] = [
      { id: "done", title: "All done", body: "Targetless card." },
    ];
    render(<Harness steps={steps} />);
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "All done" });
    expect(card()!.style.left).not.toBe("12px");

    Object.defineProperty(window, "innerWidth", {
      value: 375,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 812,
      configurable: true,
    });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => {
      expect(card()!.style.left).toBe("12px");
      expect(card()!.style.right).toBe("12px");
    });
  });

  it("restores focus to a valid control when skipped, never leaving focus on body", async () => {
    render(<Harness steps={STEPS} />);
    const start = screen.getByText("Start");
    start.focus();
    fireEvent.click(start);
    await screen.findByRole("heading", { name: "First" });
    await waitFor(() => expect(document.activeElement).toBe(card()));

    fireEvent.keyDown(card()!, { key: "Escape" });
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(start);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("stays inside an active modal's aria-modal subtree, shares its Tab trap, and hands Escape/focus back", async () => {
    const onClose = vi.fn();
    function DialogTour() {
      const steps: WalkthroughStep[] = [
        { id: "in-modal", target: "#clip-control", title: "Why", body: "" },
      ];
      const [state, dispatch] = useWalkthrough(steps);
      return (
        <>
          <button type="button" onClick={() => dispatch({ type: "start" })}>
            Start
          </button>
          <Dialog labelledBy="clip-h" onClose={onClose}>
            <h2 id="clip-h">Clip</h2>
            <button id="clip-control" type="button">
              Download
            </button>
            <button type="button">Edit clip</button>
          </Dialog>
          <Walkthrough
            steps={steps}
            state={state}
            dispatch={dispatch}
            location={HOME}
            label="Tour"
          />
        </>
      );
    }

    render(<DialogTour />);
    const modal = screen.getByRole("dialog", { name: "Clip" });
    fireEvent.click(screen.getByText("Start"));
    await screen.findByRole("heading", { name: "Why" });
    const coach = card()!;
    // Coach card sits inside the active modal's aria-modal subtree.
    expect(modal.contains(coach)).toBe(true);

    // Tabbing past the last coach button wraps to the first dialog control (never body).
    const done = screen.getByRole("button", { name: "Done" });
    done.focus();
    fireEvent.keyDown(done, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Download" }),
    );

    // Shift+Tab from the first dialog control wraps to the last coach button.
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(done);

    // Escape on the focused coach skips the tour, keeps the dialog open, and focuses inside it.
    fireEvent.keyDown(done, { key: "Escape" });
    expect(card()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(modal.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("does not immediately re-advance on Back when a page trigger hasn't cleared yet", async () => {
    const onBack = vi.fn();
    const steps: WalkthroughStep[] = [
      { id: "top", target: "#one", title: "Top", body: "" },
      {
        id: "open",
        target: "#two",
        title: "Open",
        body: "",
        advanceOn: {
          kind: "page",
          matches: (loc) => loc.search.includes("clip="),
        },
      },
      { id: "why", target: "#one", title: "Why", body: "" },
    ];
    function BackHarness({ location }: { location: WalkthroughLocation }) {
      const [state, dispatch] = useWalkthrough(steps);
      return (
        <>
          <button
            type="button"
            onClick={() => dispatch({ type: "start", index: 2 })}
          >
            Start at Why
          </button>
          <div id="one">One</div>
          <div id="two">Two</div>
          <Walkthrough
            steps={steps}
            state={state}
            dispatch={dispatch}
            location={location}
            label="Tour"
            onBack={onBack}
          />
        </>
      );
    }

    const { rerender } = render(
      <BackHarness
        location={{ pathname: "/jobs/j/results", search: "clip=c004" }}
      />,
    );
    fireEvent.click(screen.getByText("Start at Why"));
    await screen.findByRole("heading", { name: "Why" });

    // Back from Why while `?clip=c004` is still momentarily in the URL must land on Open.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", { name: "Open" })).toBeTruthy();

    // Once `?clip=` clears, opening a clip later advances normally to Why.
    rerender(
      <BackHarness location={{ pathname: "/jobs/j/results", search: "" }} />,
    );
    expect(screen.getByRole("heading", { name: "Open" })).toBeTruthy();
    rerender(
      <BackHarness
        location={{ pathname: "/jobs/j/results", search: "clip=c004" }}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Why" })).toBeTruthy();
  });

  it("remeasures and refocuses the card inside the viewport when moving out of an unmounting modal", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 900,
      configurable: true,
    });
    // Simulate a right-column List row at 1440 px (`left: 740, width: 640 -> right: 1380`).
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.id === "right-row") {
          return {
            top: 220,
            left: 740,
            width: 640,
            height: 260,
            bottom: 480,
            right: 1380,
            x: 740,
            y: 220,
            toJSON: () => ({}),
          } as DOMRect;
        }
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
    // Report realistic card size when connected, and 0 when detached (just like a tearing-down portal).
    const origWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    const origHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.isConnected ? 352 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.isConnected ? 176 : 0;
      },
    });

    try {
      const steps: WalkthroughStep[] = [
        {
          id: "open",
          target: "#right-row",
          placement: "right",
          title: "Open clip #4",
          body: "",
        },
        { id: "why", target: "#clip-why", title: "Why", body: "" },
      ];
      function ModalBackHarness({ open }: { open: boolean }) {
        const [state, dispatch] = useWalkthrough(steps);
        return (
          <>
            <button
              type="button"
              onClick={() => dispatch({ type: "start", index: 1 })}
            >
              Start Why
            </button>
            <div id="right-row">Right list row</div>
            {open && (
              <Dialog labelledBy="modal-h" onClose={() => undefined}>
                <h2 id="modal-h">Clip</h2>
                <div id="clip-why">Score</div>
              </Dialog>
            )}
            <Walkthrough
              steps={steps}
              state={state}
              dispatch={dispatch}
              location={HOME}
              label="Tour"
            />
          </>
        );
      }

      const { rerender } = render(<ModalBackHarness open />);
      fireEvent.click(screen.getByText("Start Why"));
      await screen.findByRole("heading", { name: "Why" });

      // Step Back (still inside the modal for one tick), then unmount the modal (portal -> body).
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByRole("heading", { name: "Open clip #4" });
      rerender(<ModalBackHarness open={false} />);

      await waitFor(() => {
        const mountedCard = card()!;
        expect(document.body.contains(mountedCard)).toBe(true);
        expect(document.activeElement).toBe(mountedCard);
        expect(document.activeElement).not.toBe(document.body);
        const left = Number.parseFloat(mountedCard.style.left);
        expect(left).toBeGreaterThanOrEqual(8);
        expect(left + 352).toBeLessThanOrEqual(1440 - 8);
      });
    } finally {
      if (origWidth)
        Object.defineProperty(HTMLElement.prototype, "offsetWidth", origWidth);
      if (origHeight)
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetHeight",
          origHeight,
        );
    }
  });
});
