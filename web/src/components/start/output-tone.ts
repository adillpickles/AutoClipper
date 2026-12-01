// What a job makes, as one of three colors (#306): clips, clips and a highlights video, or a
// highlights video. The start page's selector, submit button and backdrop and the setup page's
// Find moments take the color of the chosen option through the `--tone` custom property
// (globals.css), so a change of option fades from one color to the next.

import type { CSSProperties } from "react";

import type { JobOutputs } from "@/lib/api/types";

export type OutputTone = "clips" | "both" | "highlights";

/** The tone of a set of outputs: both, highlights only, else clips (nothing asked is clips). */
export function outputTone(outputs: JobOutputs): OutputTone {
  if (outputs.clips && outputs.highlights) return "both";
  if (outputs.highlights) return "highlights";
  return "clips";
}

const TONE_VAR: Readonly<Record<OutputTone, string>> = {
  clips: "var(--option-clips)",
  both: "var(--option-both)",
  highlights: "var(--option-highlights)",
};

/** Inline style that sets `--tone` for an element and everything in it. */
export function toneStyle(tone: OutputTone): CSSProperties {
  return { "--tone": TONE_VAR[tone] } as CSSProperties;
}

/** The outputs each tone stands for, as the setup page's output choice sets them. */
export const TONE_OUTPUTS: Readonly<Record<OutputTone, JobOutputs>> = {
  clips: { clips: true, highlights: false },
  both: { clips: true, highlights: true },
  highlights: { clips: false, highlights: true },
};

/** The tones in the order the output choice shows them. */
export const OUTPUT_TONES: readonly OutputTone[] = [
  "clips",
  "both",
  "highlights",
];

export const TONE_LABELS: Readonly<Record<OutputTone, string>> = {
  clips: "Clips",
  both: "Clips + highlights",
  highlights: "Highlights",
};
