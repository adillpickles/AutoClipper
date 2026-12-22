"use client";

import type { ChannelVodsResponse } from "@/lib/api/types";

import { WandIcon } from "./icons";
import { TrackChannelForm } from "./track-channel-form";

/** What each placeholder tile of the preview shows: the states a tracked VOD can be in. */
const GHOSTS: ReadonlyArray<"new" | "done" | "running" | "plain"> = [
  "new",
  "done",
  "running",
  "plain",
  "done",
  "plain",
  "new",
  "plain",
  "done",
  "plain",
];

/** Whole rows only: 2 columns on a phone, 3 on a tablet, 5 on a wide window. */
function ghostVisibility(index: number, rows: number): string {
  return [
    index < 2 * rows ? "flex" : "hidden",
    index < 3 * rows ? "sm:flex" : "sm:hidden",
    index < 5 * rows ? "lg:flex" : "lg:hidden",
  ].join(" ");
}

/**
 * The preview under the field: a grid of empty VOD tiles in the states the page will show (new,
 * processed, processing), fading out downwards, under a line that says it's a preview, and
 * still (no sheen), so it never reads as something loading. Decorative.
 */
function GhostGrid({ rows }: { rows: 1 | 2 }) {
  return (
    <>
      <p aria-hidden="true" className="mt-14 text-sm text-ink-tertiary">
        A tracked channel&apos;s streams and videos show up here, like this
      </p>
      <div
        aria-hidden="true"
        className="pointer-events-none mt-4 grid w-full grid-cols-2 gap-x-4 gap-y-6 [mask-image:linear-gradient(to_bottom,black_10%,transparent)] opacity-60 sm:grid-cols-3 lg:grid-cols-5"
      >
        {GHOSTS.map((kind, index) => (
          <div
            key={index}
            className={`flex-col gap-2 motion-safe:animate-rise-in ${ghostVisibility(index, rows)}`}
            style={{ animationDelay: `${120 + index * 45}ms` }}
          >
            <div className="relative aspect-video overflow-hidden rounded-card bg-surface-panel">
              {kind === "new" && (
                <span className="absolute top-2 right-2 h-5 w-9 rounded-pill bg-accent/80" />
              )}
              {kind === "done" && (
                <span className="absolute top-2 right-2 size-6 rounded-full bg-status-done/80" />
              )}
              {kind === "running" && (
                <span className="absolute inset-0 flex items-center justify-center">
                  <span className="relative h-7 w-28 overflow-hidden rounded-pill border border-status-running/40 bg-status-running-soft">
                    <span className="absolute inset-y-0 left-0 w-1/2 bg-status-running/25" />
                  </span>
                </span>
              )}
              {kind === "plain" && (
                <span className="absolute inset-0 flex items-center justify-center text-ink-tertiary/50">
                  <WandIcon className="size-6" />
                </span>
              )}
              <span className="absolute right-2 bottom-2 h-4 w-10 rounded-[0.3125rem] bg-black/40" />
            </div>
            <span className="h-3 w-4/5 rounded-pill bg-surface-panel" />
            <span className="h-2.5 w-1/3 rounded-pill bg-surface-panel" />
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * The page with no channel to show: a big centred field that tracks one, the one line that says
 * what tracking gives you, and a preview of the grid it fills. `compact` sits under the tracked
 * channels bar (a `?channel=` that isn't tracked).
 */
export function TrackHero({
  initialValue,
  autoSubmit,
  compact,
  onTracked,
}: {
  initialValue: string;
  autoSubmit: boolean;
  compact: boolean;
  onTracked: (login: string, data: ChannelVodsResponse | null) => void;
}) {
  return (
    <section
      aria-labelledby="track-channel-heading"
      className={`relative isolate flex flex-col items-center px-1 pb-10 text-center ${
        compact ? "pt-6 sm:pt-10" : "pt-6 sm:pt-[max(2.5rem,12vh)]"
      }`}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 -top-10 -z-10 h-[30rem] bg-[radial-gradient(ellipse_55%_60%_at_50%_30%,var(--accent-soft),transparent_70%)]"
      />
      <h2
        id="track-channel-heading"
        className="text-display font-semibold text-balance text-ink-primary"
      >
        Track a channel
      </h2>
      <p className="mt-3 max-w-2xl text-label text-balance text-ink-secondary">
        Add a Twitch or YouTube channel. Its past streams and videos land here,
        ready to process in one click.
      </p>
      <div className="mt-8 w-full max-w-2xl">
        <TrackChannelForm
          variant="hero"
          initialValue={initialValue}
          autoSubmit={autoSubmit}
          onTracked={onTracked}
        />
      </div>
      <GhostGrid rows={compact ? 1 : 2} />
    </section>
  );
}
