"use client";

import { useState } from "react";

import {
  MIN_CLIP_COUNT,
  MAX_CLIP_COUNT,
  clampClipCount,
} from "@/lib/clip-count";

/** How many clips to show and render: a stepper and an Auto toggle button. */
export function ClipCountControl({
  value,
  autoValue,
  onSelect,
  onStep,
}: {
  /** Chosen count, or null for automatic. */
  value: number | null;
  /** The automatic count for the current analyzed range. */
  autoValue: number;
  onSelect: (next: number | null) => void;
  onStep: (delta: number) => void;
}) {
  const shown = value ?? autoValue;
  // What's being typed: the box may be empty for a moment, so "10" can become "7".
  const [typed, setTyped] = useState<string | null>(null);
  const button =
    "inline-flex size-8 items-center justify-center rounded-pill text-sm font-medium text-ink-secondary transition-colors hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";
  return (
    <div className="inline-flex w-fit items-center gap-0.5 rounded-pill bg-surface-control p-0.5">
      <button
        type="button"
        aria-label="Fewer clips"
        onClick={() => onStep(-1)}
        disabled={shown <= MIN_CLIP_COUNT}
        className={button}
      >
        −
      </button>
      <input
        type="number"
        min={MIN_CLIP_COUNT}
        max={MAX_CLIP_COUNT}
        step={1}
        aria-label="Number of clips"
        value={typed ?? shown}
        onFocus={(event) => event.target.select()}
        onBlur={() => setTyped(null)}
        onChange={(event) => {
          setTyped(event.target.value);
          if (event.target.value === "") return;
          const next = Number(event.target.value);
          if (Number.isFinite(next)) onSelect(clampClipCount(next));
        }}
        className="h-8 w-10 [appearance:textfield] rounded-pill bg-transparent text-center text-sm font-medium text-ink-primary tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <button
        type="button"
        aria-label="More clips"
        onClick={() => onStep(1)}
        disabled={shown >= MAX_CLIP_COUNT}
        className={button}
      >
        +
      </button>
      <button
        type="button"
        aria-pressed={value === null}
        onClick={() => onSelect(null)}
        className={`inline-flex h-8 items-center rounded-pill px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
          value === null
            ? "bg-surface-elevated text-ink-primary"
            : "text-ink-secondary hover:text-ink-primary"
        }`}
      >
        Auto
      </button>
    </div>
  );
}
