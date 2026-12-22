import { describe, expect, it } from "vitest";

import type { Candidate } from "@/lib/api/types";
import {
  measuredReason,
  reasonFor,
  signalDetailsFor,
  titleFor,
} from "./reason";

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    candidate_id: "c001",
    rank: 1,
    score: 1,
    start_s: 10,
    end_s: 40,
    source: "discovered",
    n_viewer_clips: 0,
    top_signals: [],
    ...overrides,
  };
}

describe("titles, reasons and details with unusual data", () => {
  it("trims titles and falls back for whitespace-only titles", () => {
    expect(titleFor(candidate({ title: "  My clip  " }))).toBe("My clip");
    expect(titleFor(candidate({ title: "   " }))).toBe("Stream moment");
    expect(titleFor(candidate({ title: null }))).toBe("Stream moment");
    expect(titleFor(candidate({ title: "加藤純一".repeat(50) }))).toBe(
      "加藤純一".repeat(50),
    );
    expect(
      titleFor(
        candidate({
          top_signals: ["chat_msg_rate_z", "audio_rms_z"],
          n_viewer_clips: 0,
        }),
      ),
    ).toBe("Loud audio & chat spike");
  });

  it("prefers a trimmed AI summary and ignores blank summaries", () => {
    expect(
      reasonFor(
        candidate({
          ai_summary: "  A clutch play  ",
          reason: "Chat exploded.",
        }),
      ),
    ).toBe("A clutch play");
    expect(
      reasonFor(candidate({ ai_summary: "   ", reason: "Chat exploded." })),
    ).toBe("Chat exploded.");
    expect(
      measuredReason(candidate({ ai_summary: "AI", reason: "Measured." })),
    ).toBe("Measured.");
  });

  it("keeps server reasons with digits when grades are present, and rewrites old ones", () => {
    const newResult = candidate({
      reason: "Chat jumped to 6x its usual rate",
      grades: {
        chat: { grade: "A", note: "Busy" },
        audio: { grade: null, note: "Muted" },
        viewer_clips: { grade: null, note: "None" },
      },
    });
    expect(reasonFor(newResult)).toBe("Chat jumped to 6x its usual rate");
    const oldResult = candidate({
      reason: "Chat jumped to 6x its usual rate; ranked lower: near stream end",
      title: "Laugh reactions & audio",
      signal_strength: { chat_z: 3.4, audio_z: 2.6 },
      n_viewer_clips: 0,
    });
    expect(reasonFor(oldResult)).toBe(
      "Chat erupted in laughter while the audio got loud; ranked lower: near stream end",
    );
  });

  it("handles empty signals, negative clip counts and unknown signal prefixes", () => {
    expect(reasonFor(candidate({ n_viewer_clips: -2 }))).toBe(
      "Steady activity throughout",
    );
    expect(
      reasonFor(candidate({ n_viewer_clips: -2, top_signals: ["mystery"] })),
    ).toBe("Chat and audio stood out here");
    expect(reasonFor(candidate({ n_viewer_clips: 2 }))).toBe(
      "Viewers clipped this moment",
    );
    expect(
      reasonFor(candidate({ top_signals: ["mystery", "chat_laugh_rate_z"] })),
    ).toBe("Chat was laughing");
  });

  it("returns explicit empty signal_details and derives deduplicated fallback details", () => {
    expect(
      signalDetailsFor(
        candidate({
          signal_details: [],
          top_signals: ["chat_msg_rate_z"],
          n_viewer_clips: 2,
        }),
      ),
    ).toEqual([]);
    expect(
      signalDetailsFor(
        candidate({
          signal_details: null as never,
          top_signals: ["mystery", "mystery", "chat_laugh_rate_z"],
          n_viewer_clips: 1,
        }),
      ),
    ).toEqual([
      { kind: "mystery", label: "Signal", detail: "mystery" },
      {
        kind: "chat_laugh",
        label: "Chat reaction",
        detail: "Chat was laughing",
      },
      {
        kind: "viewer_clips",
        label: "Viewer clips",
        detail: "1 viewer clip overlaps this moment",
      },
    ]);
  });

  it("keeps long unicode server reasons intact", () => {
    const reason = "🔥 Chat lost it 加藤純一".repeat(10);
    expect(reasonFor(candidate({ reason }))).toBe(reason);
  });
});
