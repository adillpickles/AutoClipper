"use client";

import type { ReactNode } from "react";

import { IconLink } from "@/components/ui/icon-button";
import {
  FilmIcon,
  ScissorsIcon,
  SettingsIcon,
  SparkIcon,
} from "@/components/ui/icons";
import { Skeleton } from "@/components/ui/skeleton";
import type { JobOutputs, Profile } from "@/lib/api/types";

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
 * What to make, under the link box: one option per profile (`GET /profiles`; the built-ins are
 * Clips, Clips + highlights and Highlights), each in the color of what it makes, with a thumb
 * that slides to the chosen one. A cog opens Settings, where the profiles are edited.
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
  if (profiles === null) {
    return (
      <div aria-hidden="true" className="flex h-[3.25rem] items-center">
        <Skeleton className="h-[3.25rem] w-[22rem] max-w-[80vw] rounded-pill" />
      </div>
    );
  }
  const current = value ?? profiles[0]?.profile_id ?? "";
  return (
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
      <IconLink href="/settings" label="Edit presets" size="md">
        <SettingsIcon />
      </IconLink>
    </div>
  );
}
