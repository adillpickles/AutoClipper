"use client";

// A number split into its parts: one bar, a button per part, and one line about the part picked.

import { useState } from "react";

import { FOCUS_RING } from "@/components/ui/button";

export interface BarPart {
  key: string;
  label: string;
  /** Beside the label: "0.99", "+0.14" or "45%". */
  value: string;
  /** Its share of the bar's width, against the other parts. */
  size: number;
  /** Background class of its segment and its dot. */
  tone: string;
  /** One line, shown while the part is picked. */
  note: string;
}

export function SplitBar({
  label,
  parts,
}: {
  label: string;
  parts: readonly BarPart[];
}) {
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const picked = parts.find((p) => p.key === pickedKey) ?? parts[0];
  if (!picked) return null;
  return (
    <span
      role="group"
      aria-label={label}
      className="flex flex-col gap-2"
      data-testid="split-bar"
    >
      <span aria-hidden="true" className="flex h-3.5 w-full gap-0.5">
        {parts.map((p) => (
          <span
            key={p.key}
            onClick={() => setPickedKey(p.key)}
            className={`min-w-1.5 cursor-pointer rounded-[3px] transition-opacity ${p.tone} ${p === picked ? "" : "opacity-45"}`}
            style={{ flex: `${p.size} 1 0%` }}
          />
        ))}
      </span>
      <span className="flex flex-wrap gap-1.5">
        {parts.map((p) => (
          <button
            key={p.key}
            type="button"
            aria-pressed={p === picked}
            onClick={() => setPickedKey(p.key)}
            className={`flex min-h-9 items-center gap-1.5 rounded-control px-2.5 text-sm text-ink-primary transition-colors ${
              p === picked
                ? "bg-surface-elevated"
                : "bg-surface-control hover:bg-surface-elevated"
            } ${FOCUS_RING}`}
          >
            <span
              aria-hidden="true"
              className={`size-2 rounded-full ${p.tone}`}
            />
            {p.label}{" "}
            <span className="font-semibold tabular-nums">{p.value}</span>
          </button>
        ))}
      </span>
      <span aria-live="polite" className="text-sm text-ink-secondary">
        {picked.note}
      </span>
    </span>
  );
}
