"use client";

// How today's model's score for one piece adds up: the share of the stream it beats, then what
// viewers' clips added.

import {
  shareScore,
  shareWords,
  type ClipPick,
  type Explanation,
} from "@/lib/how-it-works";
import type { PieceMath } from "@/lib/how-it-works-math";

import { SplitBar, type BarPart } from "./split-bar";

export function ModelScore({
  e,
  math,
  pick = null,
}: {
  e: Explanation;
  math: PieceMath;
  /** The clip this piece became, to say how many viewer clips it has. */
  pick?: ClipPick | null;
}) {
  const shown = shareScore(math);
  const parts: BarPart[] = [
    {
      key: "model",
      label: "Chat and voice",
      value: shown.share,
      size: math.ruled,
      tone: "bg-accent",
      note: `The model compared ${e.model?.signals} signals: this beats ${shareWords(math.base)} of the stream.`,
    },
  ];
  if (math.clips > 0) {
    const count = pick?.clipCount ?? 0;
    parts.push({
      key: "clips",
      label: "Viewer clips",
      value: `+${shown.clips}`,
      size: math.clips,
      tone: "bg-score-high",
      note: `${count > 0 ? `${count} viewer ${count === 1 ? "clip" : "clips"} here. ` : ""}The more people clip a moment, the more it adds.`,
    });
  }
  return <SplitBar label={`Score ${shown.total}`} parts={parts} />;
}
