"use client";

import { useEffect, useState, type ReactNode } from "react";

import { IconLink } from "@/components/ui/icon-button";
import {
  FilmIcon,
  PlusIcon,
  ScissorsIcon,
  SparkIcon,
} from "@/components/ui/icons";
import { PREFLIGHT_CHANGED_EVENT } from "@/components/shell/use-preflight-setup";
import { Skeleton } from "@/components/ui/skeleton";
import { getApiClient } from "@/lib/api/client";
import type { Health, JobOutputs, Profile } from "@/lib/api/types";
import { profileSummary, serverCapabilities } from "@/lib/profiles";

import { outputTone } from "./output-tone";
import { ToneSelector } from "./tone-selector";

/** The icon of a set of outputs: scissors for clips, a film strip for a highlights video, a spark for both. */
export function outputsIcon(
  outputs: JobOutputs,
  className = "size-4",
): ReactNode {
  const { clips, highlights } = outputs;
  if (clips && highlights) return <SparkIcon className={className} />;
  if (highlights) return <FilmIcon className={className} />;
  return <ScissorsIcon className={className} />;
}

/** A profile's icon: scissors for clips, a film strip for a highlights video, a spark for both. */
export function profileIcon(profile: Profile, className = "size-4"): ReactNode {
  return outputsIcon(profile.outputs, className);
}

/**
 * The server's capabilities for the summary line; `undefined` until it answers (or fails). Asked
 * again when the setup changes: captions need FFmpeg, which a first launch is still downloading.
 */
function useHealth(): Health | null | undefined {
  const [health, setHealth] = useState<Health | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    const ask = () => {
      Promise.resolve()
        .then(() => getApiClient().getHealth())
        .then((next) => {
          if (!cancelled) setHealth(next ?? null);
        })
        .catch(() => {
          if (!cancelled) setHealth((known) => known ?? null);
        });
    };
    ask();
    window.addEventListener(PREFLIGHT_CHANGED_EVENT, ask);
    return () => {
      cancelled = true;
      window.removeEventListener(PREFLIGHT_CHANGED_EVENT, ask);
    };
  }, []);
  return health;
}

/**
 * What to make, under the link box: one option per profile (`GET /profiles`; the built-ins are
 * Clips, Clips + highlights and Highlights), each in the color of what it makes, with a thumb
 * that slides to the chosen one, and a line under them saying what the chosen one makes
 * (layout, captions, clip length), so picking a preset visibly changes what "Find moments"
 * makes. A + opens Settings on a new profile.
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
  const health = useHealth();
  if (profiles === null) {
    return (
      <div aria-hidden="true" className="flex h-[3.25rem] items-center">
        <Skeleton className="h-[3.25rem] w-[22rem] max-w-[80vw] rounded-pill" />
      </div>
    );
  }
  const current = value ?? profiles[0]?.profile_id ?? "";
  const chosen = profiles.find((profile) => profile.profile_id === current);
  const summary =
    chosen && health !== undefined
      ? profileSummary(chosen, serverCapabilities(health))
      : null;
  return (
    <div className="flex max-w-full min-w-0 flex-col items-center gap-2.5">
      <div className="flex max-w-full min-w-0 items-center gap-1.5">
        <ToneSelector
          label="Preset"
          hideIconsOnPhone
          options={profiles.map((profile) => ({
            value: profile.profile_id,
            label: profile.name,
            icon: profileIcon(profile),
            tone: outputTone(profile.outputs),
          }))}
          value={current}
          onChange={onChange}
          disabled={disabled}
        />
        <IconLink href="/settings?new=1" label="New preset" size="md">
          <PlusIcon />
        </IconLink>
      </div>
      <p
        data-testid="preset-summary"
        aria-live="polite"
        className="min-h-5 text-center text-sm text-ink-tertiary"
      >
        {summary}
      </p>
    </div>
  );
}
