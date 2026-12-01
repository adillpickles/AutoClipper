// The stream's measured chat rate (amber area) and loudness (line) drawn behind the scrub track
// (#213). A measured quiet stretch sits on a thin baseline; a stretch with no chat data (a gap in
// the replay, #304) is a hatched band instead, so missing never looks like quiet (#309). Loudness is context: a thin blue line capped at 60% of the track's height. Decorative and hidden from assistive tech: the timeline gives screen readers a text
// summary instead (`activitySummary`). Renders nothing when the result has no activity. The
// paths are memoized: the timeline re-renders on every pointer move while scrubbing.

import { memo, useMemo } from "react";

import type { Activity } from "@/lib/api/types";

import {
  LOUDNESS_TOP,
  VIEW_H,
  VIEW_W,
  curvePaths,
  drawableActivity,
  missingStretches,
  normalizeSeries,
} from "./activity";

/** The hatching of a "no chat data" band: thin amber diagonals, so it reads at any width. */
const NO_CHAT_HATCH =
  "bg-[repeating-linear-gradient(135deg,var(--color-signal)_0_1px,transparent_1px_6px)]";

/**
 * Hatched bands where the chat replay has no data (`null` chat points), positioned in % of the
 * VOD inside their (relative) parent. Decorative: the timeline's legend and text summary name
 * them. Also for the setup page's range strip, which draws the same chat series.
 */
export const ChatGapBands = memo(function ChatGapBands({
  activity,
  durationS,
}: {
  activity: Activity | null | undefined;
  durationS: number;
}) {
  const stretches = useMemo(() => {
    const chat = drawableActivity(activity, durationS).chat;
    return activity ? missingStretches(chat, activity.step_s, durationS) : [];
  }, [activity, durationS]);
  if (stretches.length === 0) return null;
  return (
    <>
      {stretches.map((stretch) => (
        <span
          key={stretch.startS}
          aria-hidden="true"
          data-testid="chat-gap"
          data-start-s={stretch.startS}
          data-end-s={stretch.endS}
          style={{
            left: `${(stretch.startS / durationS) * 100}%`,
            width: `${((stretch.endS - stretch.startS) / durationS) * 100}%`,
          }}
          className={`pointer-events-none absolute inset-y-0 border-b border-dashed border-signal/70 opacity-35 ${NO_CHAT_HATCH}`}
        />
      ))}
    </>
  );
});

/** The legend swatch for "No chat data", matching `ChatGapBands`. */
export function ChatGapSwatch() {
  return (
    <span
      aria-hidden="true"
      className={`h-2.5 w-3 rounded-[3px] border border-dashed border-signal/70 opacity-80 ${NO_CHAT_HATCH}`}
    />
  );
}

function activityPaths(
  activity: Activity | null | undefined,
  durationS: number,
): { chat: string[]; loudness: string[] } | null {
  const series = drawableActivity(activity, durationS);
  if (!activity || (!series.chat && !series.loudness)) return null;
  return {
    chat: series.chat
      ? curvePaths(
          normalizeSeries(series.chat, "chat"),
          activity.step_s,
          durationS,
          { area: true },
        )
      : [],
    loudness: series.loudness
      ? curvePaths(
          normalizeSeries(series.loudness, "loudness"),
          activity.step_s,
          durationS,
          { area: false, top: LOUDNESS_TOP },
        )
      : [],
  };
}

export const ActivityCurve = memo(function ActivityCurve({
  activity,
  durationS,
}: {
  activity: Activity | null | undefined;
  durationS: number;
}) {
  const paths = useMemo(
    () => activityPaths(activity, durationS),
    [activity, durationS],
  );
  if (!paths) return null;
  return (
    <>
      <ChatGapBands activity={activity} durationS={durationS} />
      <svg
        aria-hidden="true"
        focusable="false"
        data-testid="activity-curve"
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="none"
        className="pointer-events-none absolute inset-0 h-full w-full"
      >
        {paths.chat.map((d, i) => (
          <path
            key={`chat-${i}`}
            data-activity="chat"
            d={d}
            className="fill-signal/25 stroke-signal/80"
            strokeWidth={1.5}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {paths.loudness.map((d, i) => (
          <path
            key={`loudness-${i}`}
            data-activity="loudness"
            d={d}
            className="fill-none stroke-loudness"
            strokeWidth={1}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
    </>
  );
});
