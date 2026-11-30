"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { FilmIcon, ScissorsIcon, SparkIcon } from "@/components/ui/icons";
import { handleRovingKey } from "@/components/ui/roving";
import { Skeleton } from "@/components/ui/skeleton";
import type { Profile } from "@/lib/api/types";

/** A profile's icon: scissors for clips, a film strip for a highlights video, a spark for both. */
export function profileIcon(profile: Profile, className = "size-4"): ReactNode {
  const { clips, highlights } = profile.outputs;
  if (clips && highlights) return <SparkIcon className={className} />;
  if (highlights) return <FilmIcon className={className} />;
  return <ScissorsIcon className={className} />;
}

/**
 * The presets under the link box: one small card per profile (`GET /profiles`), the chosen one
 * outlined. A radio group: one Tab stop, arrows move and pick. With more presets than fit (up to
 * 8), the row scrolls sideways with a fade on the side that has more, and "Edit" stays in view.
 */
export function PresetRow({
  profiles,
  value,
  onChange,
  disabled = false,
}: {
  /** Null while loading. */
  profiles: readonly Profile[] | null;
  value: string | null;
  onChange: (profileId: string) => void;
  disabled?: boolean;
}) {
  const [fadeTarget, fadeStyle] = useEdgeFade<HTMLDivElement>();
  if (profiles === null) {
    return (
      <div aria-hidden="true" className="flex gap-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-11 w-40 shrink-0 rounded-card" />
        ))}
      </div>
    );
  }
  const ids = profiles.map((profile) => profile.profile_id);
  const current = value ?? ids[0];
  return (
    <div className="flex min-w-0 items-center gap-3">
      <div
        ref={fadeTarget}
        role="radiogroup"
        aria-label="Preset"
        onKeyDown={(event) => {
          if (!disabled) handleRovingKey(event, ids, current, onChange);
        }}
        style={fadeStyle}
        className="-m-1 flex min-w-0 [scrollbar-width:none] gap-2 overflow-x-auto p-1"
      >
        {profiles.map((profile) => {
          const selected = profile.profile_id === current;
          return (
            <button
              key={profile.profile_id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              disabled={disabled}
              onClick={() => onChange(profile.profile_id)}
              className={`flex h-11 shrink-0 items-center gap-2.5 rounded-card border pr-4 pl-1.5 text-sm font-medium transition-[background-color,border-color,color] duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-45 ${FOCUS_RING} ${
                selected
                  ? "border-primary bg-surface-elevated text-ink-primary"
                  : "border-transparent bg-surface-control text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary"
              }`}
            >
              <span
                aria-hidden="true"
                className={`flex size-8 items-center justify-center rounded-control ${
                  selected
                    ? "bg-primary text-primary-ink"
                    : "bg-surface-elevated text-ink-secondary"
                }`}
              >
                {profileIcon(profile)}
              </span>
              <span className="whitespace-nowrap">{profile.name}</span>
            </button>
          );
        })}
      </div>
      <Link
        href="/settings"
        className={`shrink-0 rounded-pill px-2 py-1 text-sm font-medium text-ink-tertiary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
      >
        Edit
        <span className="sr-only"> presets</span>
      </Link>
    </div>
  );
}
