// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { MouseEvent, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WindowScores } from "@/lib/api/types";
import type { ClipPick, Explanation, Piece } from "@/lib/how-it-works";
import { APP_MODEL } from "@/lib/how-it-works-data";

import { StreamExample } from "./stream-example";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event: MouseEvent) => event.preventDefault()}
      {...rest}
    >
      {children}
    </a>
  ),
}));

afterEach(cleanup);

function pieces(scores: number[], durationS = scores.length * 10): Piece[] {
  return scores.map((score, index) => ({
    index,
    startS: index * 10,
    endS: Math.min((index + 1) * 10, durationS),
    score,
  }));
}

function pick(rank: number, overrides: Partial<ClipPick> = {}): ClipPick {
  return {
    rank,
    candidateId: `c00${rank}`,
    title: rank === 1 ? "Big laugh" : "Clutch play",
    startS: rank === 1 ? 20 : 60,
    endS: rank === 1 ? 30 : 80,
    peakS: rank === 1 ? 25 : 65,
    score: rank === 1 ? 3.0 : 2.0,
    chatRatio: 2,
    louderDb: 4,
    measured: { chatZ: 0.5, voiceZ: 0.5 },
    fromViewers: false,
    spaced: true,
    rankScore: rank === 1 ? 3.0 : 2.0,
    peakIndex: rank === 1 ? 2 : 6,
    source: "both",
    displayScore: null,
    grades: [],
    clipCount: 1,
    ...overrides,
  };
}

const SCORES = [0.1, 0.2, 3.0, 0.4, 0.5, 0.6, 2.0, 0.1, 0.2, 0.3, 1.0, 0.0];

function explanation(overrides: Partial<Explanation> = {}): Explanation {
  return {
    durationS: 120,
    pieces: pieces(SCORES),
    pieceCount: 12,
    analyzed: { startS: 0, endS: 120 },
    picks: [pick(1), pick(2)],
    chat: null,
    loudness: null,
    stepS: 10,
    minGapS: 60,
    scoredFrom: "chat_and_voice",
    trainedModel: false,
    model: null,
    modelRating: false,
    trace: null,
    ...overrides,
  };
}

/** A long stream so the example opens on a 10-minute stretch and can zoom out. */
function longExplanation(): Explanation {
  const scores = Array.from({ length: 120 }, (_, i) =>
    i === 11 ? 3.0 : i === 59 ? 2.0 : 0.1 * (i % 4),
  );
  return explanation({
    durationS: 1200,
    pieces: pieces(scores, 1200),
    pieceCount: 120,
    analyzed: { startS: 0, endS: 1200 },
    picks: [
      pick(1, { startS: 100, endS: 130, peakS: 115, peakIndex: 11 }),
      pick(2, { startS: 580, endS: 620, peakS: 595, peakIndex: 59 }),
    ],
  });
}

/** Saved score trace for the default fixture, with one skipped peak (piece 7). */
function traceWithSignals(): WindowScores {
  const scores = [0.2, 0.3, 2.5, 0.4, 0.5, 0.6, 1.0, 1.2, 0.2, 0.3, 0.1, 0.0];
  return {
    start_s: 0,
    window_s: 10,
    stride_s: 10,
    scores,
    smoothed: [...scores],
    smooth_windows: 3,
    min_gap_s: 60,
    rules_applied: true,
    peak_indices: [2, 6, 7],
    kept_peak_indices: [2, 6],
    candidate_peaks: [
      { candidate_id: "c001", window_index: 2 },
      { candidate_id: "c002", window_index: 6 },
    ],
    base_scores: [...scores],
    rules_median: 0,
    rule_adjustments: [],
    signals: {
      chat_rate: scores.map((_, i) => (i === 2 ? 2.0 : 1.0)),
      chat_z: scores.map((_, i) => (i === 2 ? 2.0 : 0.5)),
      chat_mean: 1,
      chat_std: 0.5,
      loudness: scores.map(() => 0.1),
      loudness_z: scores.map(() => 0.5),
      loudness_mean: 0.1,
      loudness_std: 0.02,
    },
  };
}

function chart() {
  return screen.getByRole("group", {
    name: "Stream chart. Arrow keys step through it.",
  });
}

function readout() {
  return screen.getByTestId("example-readout").textContent;
}

function renderExample(value: Explanation = explanation(), jobId = "job_1") {
  return render(<StreamExample jobId={jobId} explanation={value} />);
}

describe("StreamExample", () => {
  it("walks Cut, Score and Pick, with each stage's sentence and the ranked clip links", () => {
    renderExample();

    expect(
      screen.getByRole("radio", { name: "1 Cut" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Cut into 12 ten-second pieces.",
    );
    expect(
      screen.queryByRole("list", { name: "Clips, best first" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Higher when chat and voice jump above usual.",
    );
    expect(
      screen.queryByRole("list", { name: "Clips, best first" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The 2 highest peaks, at least a minute apart, become clips.",
    );
    expect(screen.getByTestId("pick-why").textContent).toContain(
      "Ranked by score, not time.",
    );
    const clips = within(
      screen.getByRole("list", { name: "Clips, best first" }),
    );
    const links = clips.getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute("href")).toBe("/jobs/job_1/results?clip=c001");
    expect(links[0].textContent).toContain("Big laugh");
    expect(links[0].textContent).toContain(
      "0:20 · Chat 2× faster, louder voice",
    );
    expect(links[1].getAttribute("href")).toBe("/jobs/job_1/results?clip=c002");
    expect(links[1].textContent).toContain("Clutch play");

    // Pointing at or focusing a clip explains it in the readout.
    fireEvent.pointerEnter(links[1]);
    expect(readout()).toBe("Clip 2 · 1:00 · Chat 2× faster, louder voice");
    fireEvent.focus(links[0]);
    expect(readout()).toBe("Clip 1 · 0:20 · Chat 2× faster, louder voice");
    // Changing the stage clears the readout.
    fireEvent.click(screen.getByRole("radio", { name: "1 Cut" }));
    expect(readout()).toBe("Tap the chart for details.");
  });

  it("steps through the chart with the keyboard in time, score and rank order", () => {
    renderExample();
    expect(readout()).toBe("Tap the chart for details.");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Piece 1 of 12 · 0:00–0:10");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Piece 2 of 12 · 0:10–0:20");
    fireEvent.keyDown(chart(), { key: "End" });
    expect(readout()).toBe("Piece 12 of 12 · 1:50–2:00");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Piece 12 of 12 · 1:50–2:00");
    fireEvent.keyDown(chart(), { key: "Home" });
    expect(readout()).toBe("Piece 1 of 12 · 0:00–0:10");
    fireEvent.keyDown(chart(), { key: "ArrowLeft" });
    expect(readout()).toBe("Piece 1 of 12 · 0:00–0:10");

    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(readout()).toBe("Tap the chart for details.");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("0:20–0:30 · score 3.0, far above normal · clip 1");
    fireEvent.keyDown(chart(), { key: "ArrowDown" });
    expect(readout()).toBe("1:00–1:10 · score 2.0, above normal · clip 2");
    fireEvent.keyDown(chart(), { key: "ArrowUp" });
    expect(readout()).toBe("0:20–0:30 · score 3.0, far above normal · clip 1");

    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(readout()).toBe("Tap the chart for details.");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Clip 1 · 0:20 · Chat 2× faster, louder voice");
    fireEvent.keyDown(chart(), { key: "End" });
    expect(readout()).toBe("Clip 2 · 1:00 · Chat 2× faster, louder voice");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Clip 2 · 1:00 · Chat 2× faster, louder voice");
    fireEvent.keyDown(chart(), { key: "ArrowLeft" });
    expect(readout()).toBe("Clip 1 · 0:20 · Chat 2× faster, louder voice");
  });

  it("only offers Close up and Whole stream for a long stream, and resets the readout on change", () => {
    const shortView = renderExample();
    expect(screen.queryByRole("radiogroup", { name: "View" })).toBeNull();
    shortView.unmount();

    renderExample(longExplanation());
    const view = within(screen.getByRole("radiogroup", { name: "View" }));
    expect(
      view
        .getByRole("radio", { name: "Close up" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      view
        .getByRole("radio", { name: "Whole stream" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    // The close-up span holds clip 1, 1:10–11:10.
    expect(screen.getByText("1:10")).toBeTruthy();
    expect(screen.getByText("11:10")).toBeTruthy();
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Piece 8 of 120 · 1:10–1:20");

    fireEvent.click(view.getByRole("radio", { name: "Whole stream" }));
    expect(readout()).toBe("Tap the chart for details.");
    expect(screen.getByText("20:00")).toBeTruthy();
    expect(screen.queryByText("11:10")).toBeNull();
    expect(
      view
        .getByRole("radio", { name: "Whole stream" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("Piece 1 of 120 · 0:00–0:10");

    fireEvent.click(view.getByRole("radio", { name: "Close up" }));
    expect(screen.getByText("11:10")).toBeTruthy();
  });

  it("points at a piece or a clip on the chart and clears on pointer leave", () => {
    renderExample();
    const plot = chart().firstElementChild as HTMLElement;
    plot.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        width: 1000,
        height: 200,
        right: 1000,
        bottom: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Cut: 150 px into a 1000 px chart over 120 s is 18 s, piece 2.
    fireEvent.pointerMove(plot, {
      clientX: 150,
      clientY: 100,
      pointerType: "mouse",
    });
    expect(readout()).toBe("Piece 2 of 12 · 0:10–0:20");
    fireEvent.pointerLeave(plot, { pointerType: "mouse" });
    expect(readout()).toBe("Tap the chart for details.");

    // Pick: the marker for clip 1 sits at 25 s (166.67 px of 800) in the first row.
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    fireEvent.pointerDown(plot, {
      clientX: 167,
      clientY: 16,
      pointerType: "mouse",
    });
    expect(readout()).toBe("Clip 1 · 0:20 · Chat 2× faster, louder voice");
    fireEvent.pointerLeave(plot, { pointerType: "mouse" });
    expect(readout()).toBe("Tap the chart for details.");
  });

  it("shows the saved piece formula and explains a peak that was skipped", () => {
    const trace = traceWithSignals();
    renderExample(
      explanation({
        pieces: pieces(trace.scores),
        picks: [
          pick(1, {
            title: "Big laugh",
            startS: 20,
            endS: 30,
            peakS: 25,
            score: 2.5,
            rankScore: 2.5,
            peakIndex: 2,
          }),
          pick(2, {
            title: "Clutch play",
            startS: 60,
            endS: 70,
            peakS: 65,
            score: 1.0,
            rankScore: 1.0,
            peakIndex: 6,
          }),
        ],
        trace,
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    const formula = screen.getByTestId("piece-formula");
    expect(formula.textContent).toContain("0:20–0:30");
    expect(formula.textContent).toContain("Chat 2.0/s vs usual 1.0/s");
    expect(formula.textContent).toContain("Voice as loud as usual");
    expect(within(formula).getByTestId("score-sum").textContent).toBe(
      "chat +2.00 + voice +0.50 = 2.50",
    );

    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    const why = screen.getByTestId("pick-why");
    expect(why.textContent).toContain(
      "Skipped 1:10 (1.20): too close to clip 1.",
    );
    expect(screen.getAllByTestId("skipped-peak")).toHaveLength(1);
    expect(screen.queryAllByTestId("spacing-band")).toHaveLength(2);
  });

  it("handles an older result without saved scores, and one with no clips", () => {
    const old = explanation({
      pieces: null,
      pieceCount: 4,
      durationS: 40,
      analyzed: { startS: 0, endS: 40 },
      picks: [
        pick(1, {
          startS: 20,
          endS: 30,
          peakS: 25,
          score: null,
          spaced: false,
          rankScore: 1.0,
          peakIndex: null,
          chatRatio: null,
          louderDb: null,
          measured: null,
        }),
        pick(2, {
          startS: 30,
          endS: 40,
          peakS: 35,
          score: null,
          spaced: false,
          rankScore: 0.5,
          peakIndex: null,
          chatRatio: null,
          louderDb: null,
          measured: null,
        }),
      ],
    });
    renderExample(old);

    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Cut into 4 ten-second pieces.",
    );
    fireEvent.keyDown(chart(), { key: "Home" });
    expect(readout()).toBe("Piece 1 of 4 · 0:00–0:10");

    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece is scored from chat speed and voice loudness.",
    );
    fireEvent.keyDown(chart(), { key: "ArrowRight" });
    expect(readout()).toBe("0:00–0:10");
    expect(screen.queryByTestId("piece-formula")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "The 2 best moments become clips.",
    );
    expect(screen.queryAllByTestId("spacing-band")).toHaveLength(0);
    expect(screen.queryAllByTestId("skipped-peak")).toHaveLength(0);
    const links = within(
      screen.getByRole("list", { name: "Clips, best first" }),
    ).getAllByRole("link");
    expect(links).toHaveLength(2);
    expect(links[0].textContent).toContain("Stood out from the rest");

    cleanup();
    renderExample(explanation({ picks: [] }));
    fireEvent.click(screen.getByRole("radio", { name: "3 Pick" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Nothing stood out enough to make a clip.",
    );
    expect(
      screen.queryByRole("list", { name: "Clips, best first" }),
    ).toBeNull();
    expect(screen.queryByTestId("pick-why")).toBeNull();
  });

  it("describes the scorer's signals in words", () => {
    const view = renderExample(
      explanation({ scoredFrom: "random", trace: null }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "2 Score" }));
    expect(screen.getByTestId("stage-line").textContent).toBe(
      "Each piece gets a random score.",
    );

    const lines = [
      [
        { scoredFrom: "most_replayed" as const },
        "Each piece is scored by how often YouTube viewers replayed it (its Most replayed data).",
      ],
      [
        {
          scoredFrom: "chat_and_voice" as const,
          trainedModel: true,
          model: APP_MODEL,
        },
        `A trained model scores each piece from ${APP_MODEL.signals} chat and voice signals.`,
      ],
      [
        { scoredFrom: "chat" as const, trainedModel: true, model: APP_MODEL },
        "A trained model scores each piece from its chat.",
      ],
      [
        { scoredFrom: "voice" as const },
        "Higher when the voice gets louder than usual.",
      ],
    ] as const;
    for (const [overrides, text] of lines) {
      view.rerender(
        <StreamExample jobId="job_1" explanation={explanation(overrides)} />,
      );
      expect(screen.getByTestId("stage-line").textContent).toBe(text);
    }
  });
});
