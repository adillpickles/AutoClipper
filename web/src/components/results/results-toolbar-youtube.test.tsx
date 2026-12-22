// @vitest-environment jsdom

// The results toolbar for a YouTube video (#376), which isn't ranked by chat, and its warnings
// popover, which shows text from the server and the AI helper's provider (#385).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  ResultsToolbar,
  type ResultsNote,
} from "@/components/results/results-toolbar";

function toolbar(
  props: Partial<Parameters<typeof ResultsToolbar>[0]> = {},
  notes: ResultsNote[] = [],
) {
  return render(
    <ResultsToolbar
      jobId="job_1"
      view="grid"
      onViewChange={() => undefined}
      shown={3}
      ready={3}
      rendering={0}
      notes={notes}
      onOpenHighlights={() => undefined}
      {...props}
    />,
  );
}

function rankingTip(): string {
  fireEvent.click(screen.getByRole("button", { name: "How clips are ranked" }));
  return document.body.textContent ?? "";
}

afterEach(cleanup);

describe("how a YouTube video's clips are ranked", () => {
  it("says Most replayed ranks them, not chat or viewer clips", () => {
    toolbar({ rankedBy: "most_replayed" });
    const text = rankingTip();

    expect(text).toContain("Best first, from #1.");
    expect(text).toContain(
      "The rank comes from YouTube's Most replayed data: the parts viewers went back to the most come first.",
    );
    expect(text).toContain(
      "The ring is the moment's score (0–100): how much it was replayed and how loud it got.",
    );
    expect(text).not.toMatch(/chat/i);
    expect(text).not.toMatch(/viewer clips/i);
    expect(text).not.toMatch(/stream/i);
  });

  it("says loudness ranks them when YouTube has no Most replayed data", () => {
    toolbar({ rankedBy: "loudness" });
    const text = rankingTip();

    expect(text).toContain(
      "YouTube has no Most replayed data for this video, so its loudest moments come first.",
    );
    expect(text).toContain(
      "The ring is the moment's score (0–100): how loud it got.",
    );
    expect(text).not.toMatch(/chat/i);
    expect(text).not.toMatch(/viewer clips/i);
  });

  it("counts live chat in the score of a video that has it", () => {
    toolbar({ rankedBy: "most_replayed", withChat: true });
    expect(rankingTip()).toContain(
      "how much it was replayed, how busy chat was and how loud it got.",
    );
  });

  it("says chat and audio rank a live replay without Most replayed data", () => {
    toolbar({ rankedBy: "chat_loudness", withChat: true });
    const text = rankingTip();

    expect(text).toContain(
      "YouTube has no Most replayed data for this video, so the moments where chat and audio spiked most come first.",
    );
    expect(text).not.toMatch(/viewer clips/i);
  });

  it("keeps a Twitch VOD's explanation", () => {
    toolbar();
    expect(rankingTip()).toContain(
      "The rank comes from how much chat and audio spiked",
    );
  });
});

describe("the warnings popover", () => {
  it("wraps a long message with no spaces inside the popover", () => {
    const long = `The AI helper didn't add summaries this time. ${"x".repeat(300)}`;
    toolbar({}, [{ key: "ai_helper_failed", message: long }]);

    fireEvent.click(screen.getByRole("button", { name: "1 warning" }));
    const message = screen.getByText(`${long}.`);
    expect(message.className).toContain("break-words");
    expect(message.className).toContain("min-w-0");
  });

  it("shows markup in a message as plain text", () => {
    const markup = '<img src=x onerror="alert(1)"> failed';
    toolbar({}, [{ key: "ai_helper_failed", message: markup }]);

    fireEvent.click(screen.getByRole("button", { name: "1 warning" }));
    expect(screen.getByText(`${markup}.`)).toBeTruthy();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });
});
