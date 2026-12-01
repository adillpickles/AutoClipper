// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { Candidate } from "@/lib/api/types";

import { keepRowInView, MomentList } from "./moment-list";

afterEach(cleanup);

const ROW_H = 48;
const LIST_H = 3 * ROW_H;

function moment(index: number): Candidate {
  return {
    candidate_id: `c${index}`,
    rank: index + 1,
    start_s: 60 * (index + 1),
    end_s: 60 * (index + 1) + 30,
    peak_s: 60 * (index + 1) + 10,
    score: 0.5,
    title: `Moment ${index + 1}`,
    reason: "Chat spike",
    signals: [],
  } as unknown as Candidate;
}

const MOMENTS = Array.from({ length: 8 }, (_, index) => moment(index));

/**
 * A list `LIST_H` tall holding `count` rows of `ROW_H`, laid out the way a browser would: each
 * row's box follows the list's scroll position.
 */
function layOut(list: HTMLElement) {
  const rows = Array.from(
    list.querySelectorAll<HTMLElement>("[data-moment-row]"),
  );
  Object.defineProperty(list, "clientHeight", {
    configurable: true,
    get: () => LIST_H,
  });
  Object.defineProperty(list, "scrollHeight", {
    configurable: true,
    get: () => rows.length * ROW_H,
  });
  list.getBoundingClientRect = () =>
    ({ top: 100, bottom: 100 + LIST_H, height: LIST_H }) as DOMRect;
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () => {
      const top = 100 + index * ROW_H - list.scrollTop;
      return { top, bottom: top + ROW_H, height: ROW_H } as DOMRect;
    };
  });
}

function renderList(currentId: string | null) {
  return render(
    <MomentList
      moments={MOMENTS}
      currentId={currentId}
      selectedId={null}
      playing={false}
      headingId="moments"
      onPlay={() => {}}
      onOpen={() => {}}
    />,
  );
}

describe("MomentList", () => {
  it("scrolls its own list to keep the moment under the playhead in view", () => {
    const { rerender } = renderList(null);
    const list = screen.getByTestId("moment-list-rows");
    layOut(list);
    const props = {
      moments: MOMENTS,
      selectedId: null,
      playing: false,
      headingId: "moments",
      onPlay: () => {},
      onOpen: () => {},
    };

    // A row already in view leaves the list where it is.
    rerender(<MomentList {...props} currentId="c1" />);
    expect(list.scrollTop).toBe(0);

    // The playhead reaches a moment below the fold: the list scrolls just enough to show it.
    rerender(<MomentList {...props} currentId="c5" />);
    expect(list.scrollTop).toBe(6 * ROW_H + 8 - LIST_H);

    // And back up to one above it.
    rerender(<MomentList {...props} currentId="c0" />);
    expect(list.scrollTop).toBe(0);
  });

  it("lets the wheel go on to the page at the list's ends", () => {
    renderList("c0");
    // No overscroll containment: the page scrolls once the list can't.
    expect(screen.getByTestId("moment-list-rows").className).not.toMatch(
      /overscroll/,
    );
  });
});

describe("keepRowInView", () => {
  it("does nothing when the list doesn't scroll (a phone)", () => {
    const list = document.createElement("ol");
    const row = document.createElement("li");
    Object.defineProperty(list, "clientHeight", { get: () => 400 });
    Object.defineProperty(list, "scrollHeight", { get: () => 400 });
    row.getBoundingClientRect = () =>
      ({ top: 900, bottom: 948, height: 48 }) as DOMRect;
    keepRowInView(list, row);
    expect(list.scrollTop).toBe(0);
  });
});
