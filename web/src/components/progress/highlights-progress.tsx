// The highlights video's progress in its dialog: the same vertical step rail as the analysis
// progress for the three highlights stages, plus one whole-render bar and percentage (render
// stages carry no stage_fraction, so per-step bars are off). Queued shows the quiet steps;
// captions off marks the Captions step skipped; an unknown stage lands by its index and uses
// the server's own words as its activity.

import {
  CaptionsIcon,
  FileVideoIcon,
  ScissorsIcon,
} from "@/components/ui/icons";
import { ProgressBar, Spinner } from "@/components/ui/progress";
import type { HighlightsVideo, Progress } from "@/lib/api/types";
import { renderPercent } from "@/lib/render-progress";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";

import { StepList, type ProgressStep } from "./step-list";
import type { StepStatus } from "./steps";

export const HIGHLIGHTS_PROGRESS_STEPS: readonly ProgressStep[] = [
  {
    key: "obtaining_media",
    label: "Video",
    about: "Getting the video for each moment",
    icon: FileVideoIcon,
  },
  {
    key: "transcribing",
    label: "Captions",
    about: "Writing captions for the speech",
    icon: CaptionsIcon,
  },
  {
    key: "rendering",
    label: "Render",
    about: "Cutting, joining and encoding the video",
    icon: ScissorsIcon,
  },
];

const ACTIVITY: Readonly<Record<string, string>> = {
  obtaining_media: "Getting the video",
  transcribing: "Generating captions",
  rendering: "Rendering the highlights video",
};

/** Where a highlights render's progress sits among the three steps, or null without one. */
export function locateHighlightsProgress(
  progress: Progress | null,
): { index: number; activity: string } | null {
  if (!progress) return null;
  const known = HIGHLIGHTS_PROGRESS_STEPS.findIndex(
    (step) => step.key === progress.stage,
  );
  if (known >= 0) {
    return {
      index: known,
      activity:
        ACTIVITY[progress.stage] || progress.message.trim() || "Working",
    };
  }
  // An open enum: place a stage this client doesn't know by its share of the server's stages.
  const count = progress.stage_count > 0 ? progress.stage_count : 3;
  const at =
    progress.stage_index > 0
      ? Math.min(progress.stage_index, count)
      : count > 0
        ? 1
        : 0;
  const index =
    at > 0
      ? Math.min(
          HIGHLIGHTS_PROGRESS_STEPS.length - 1,
          Math.max(
            0,
            Math.ceil((at / count) * HIGHLIGHTS_PROGRESS_STEPS.length) - 1,
          ),
        )
      : 0;
  return { index, activity: progress.message.trim() || "Working" };
}

/** Each of the three steps' status for a queued or running highlights render. */
export function highlightsStepStatuses(
  highlights: Pick<HighlightsVideo, "state" | "progress" | "captions">,
): StepStatus[] {
  const queued = highlights.state === "queued";
  const at = queued ? null : locateHighlightsProgress(highlights.progress);
  return HIGHLIGHTS_PROGRESS_STEPS.map((step, index) => {
    if (step.key === "transcribing" && !highlights.captions) return "skipped";
    if (queued || at === null) return "upcoming";
    if (index < at.index) return "done";
    if (index === at.index) {
      return highlights.state === "failed" ? "failed" : "current";
    }
    return "upcoming";
  });
}

export function HighlightsProgressPanel({
  highlights,
  keepsGoing,
}: {
  highlights: HighlightsVideo | null;
  /** The page follows the render, so closing the dialog doesn't stop it: say so. */
  keepsGoing: boolean;
}) {
  const animated = !usePrefersReducedMotion();
  if (highlights === null) {
    return (
      <div className="flex items-center gap-3 py-2 text-sm" aria-live="polite">
        <Spinner />
        <p className="font-medium text-ink-primary">
          Starting the highlights video…
        </p>
      </div>
    );
  }

  const isQueued = highlights.state === "queued";
  const progress = highlights.progress;
  const percent = isQueued ? null : renderPercent(progress);
  const located = isQueued ? null : locateHighlightsProgress(progress);
  const statuses = highlightsStepStatuses(highlights);
  const about = highlights.captions
    ? undefined
    : { transcribing: "Captions are off" };

  return (
    <div aria-live="polite" className="flex flex-col gap-5">
      {!isQueued && (
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-sm text-ink-secondary">
              Highlights video progress
            </p>
            {percent !== null && (
              <span className="text-sm font-semibold text-accent tabular-nums">
                {percent}%
              </span>
            )}
          </div>
          <ProgressBar value={percent} label="Highlights video progress" />
        </div>
      )}

      <StepList
        steps={HIGHLIGHTS_PROGRESS_STEPS}
        label="Highlights steps"
        statuses={statuses}
        activity={located?.activity ?? null}
        fraction={null}
        about={about}
        animated={animated}
        showBar={false}
        showPercent={false}
        currentTestId="highlights-step"
      />

      {keepsGoing && (
        <p className="text-sm text-ink-tertiary">
          You can close this. It keeps rendering, and the Highlights video
          button on the results shows when it&apos;s ready.
        </p>
      )}
    </div>
  );
}
