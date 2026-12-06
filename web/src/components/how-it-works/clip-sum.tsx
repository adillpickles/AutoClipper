"use client";

// The score of one piece as a sum of chips ("chat 3.10 + voice 0.40 = score 3.50"), with only the
// signals the result's scorer added. Shown numbers add up (`roundedSum`).

import type { Explanation } from "@/lib/how-it-works";
import { roundedSum, type PieceMath } from "@/lib/how-it-works-math";

/** "3.10 + 0.40 = 3.50" as chips, each part labelled. */
export function Sum({
  parts,
  total,
  totalLabel,
}: {
  parts: { label: string; value: number }[];
  total: number;
  totalLabel: string;
}) {
  const shown = roundedSum(
    parts.map((p) => p.value),
    total,
  );
  const chip = (label: string, value: string, strong = false) => (
    <span
      className={`flex flex-col items-center rounded-card px-2.5 py-1 ${strong ? "bg-accent-soft" : "bg-surface-control"}`}
    >
      <span
        className={`text-sm font-semibold tabular-nums ${strong ? "text-accent" : "text-ink-primary"}`}
      >
        {value}
      </span>
      <span className="text-2xs text-ink-secondary">{label}</span>
    </span>
  );
  return (
    <span
      className="flex flex-wrap items-center gap-1.5"
      data-testid="score-sum"
    >
      {parts.map((p, i) => (
        <span key={p.label} className="flex items-center gap-1.5">
          {i > 0 && <span className="text-ink-tertiary">+</span>}
          {chip(p.label, shown.parts[i])}
        </span>
      ))}
      <span className="text-ink-tertiary">=</span>
      {chip(totalLabel, shown.total, true)}
    </span>
  );
}

/** The scorer's sum for one piece: its chat and voice z, as the scorer counted them. */
export function ClipSum({ e, math }: { e: Explanation; math: PieceMath }) {
  const parts: { label: string; value: number }[] = [];
  if (math.chat && e.scoredFrom !== "voice") {
    parts.push({ label: "chat", value: math.chat.z ?? 0 });
  }
  if (math.loudness && e.scoredFrom !== "chat") {
    parts.push({ label: "voice", value: math.loudness.z ?? 0 });
  }
  return <Sum parts={parts} total={math.base} totalLabel="score" />;
}
