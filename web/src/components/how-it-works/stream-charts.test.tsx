// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TopTenCurveChart } from "@/components/how-it-works/stream-charts";
import type { AnalysisResult, Candidate } from "@/lib/api/types";
import backendSyntheticResult from "@/test/how-it-works-synthetic-result.json";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const BASE = backendSyntheticResult as unknown as AnalysisResult;

afterEach(cleanup);

describe("TopTenCurveChart", () => {
  it("skips rank pills without a free lane instead of overlapping them, and says so", () => {
    // Ten clips packed into the first minute of a 2-hour VOD: only three lanes fit.
    const top10: Candidate[] = Array.from({ length: 10 }, (_, i) => ({
      ...BASE.candidates[0],
      candidate_id: `c${String(i + 1).padStart(3, "0")}`,
      rank: i + 1,
      start_s: i * 4,
      end_s: i * 4 + 30,
    }));
    const result: AnalysisResult = {
      ...BASE,
      vod: { ...BASE.vod, duration_s: 7200 },
      candidates: top10,
      window_scores: null,
    };

    render(
      <TopTenCurveChart
        jobId="job_crowded"
        result={result}
        span={{ startS: 0, endS: 7200 }}
        rangeWindow={null}
        top10={top10}
        otherCandidates={[]}
        focusCandidateId="c001"
        onFocusCandidate={() => undefined}
      />,
    );

    const pills = screen.getAllByTestId(/^top10-marker-/);
    expect(pills).toHaveLength(3);
    expect(pills.map((p) => p.textContent)).toEqual(["1", "2", "3"]);
    // Pills near the left edge are clamped inside the track, never at 0%.
    for (const pill of pills) {
      expect(parseFloat(pill.style.left)).toBeGreaterThan(0);
    }
    expect(screen.getByText(/7 crowded rank pills are hidden/)).toBeTruthy();
  });
});
