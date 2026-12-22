"use client";

import { useState } from "react";

export type AvatarSize = "xs" | "sm" | "md" | "lg" | "xl" | "2xl" | "hero";

const SIZE_CLASS: Record<AvatarSize, string> = {
  xs: "size-5 text-[0.5625rem]",
  sm: "size-6 text-2xs",
  md: "size-8 text-2xs",
  lg: "size-10 text-sm",
  xl: "size-14 text-base",
  // The tracked-channels bar.
  "2xl": "size-16 text-lg",
  // The welcome screen's streamer.
  hero: "size-[clamp(3rem,13vh,7rem)] text-[clamp(1rem,4vh,2.25rem)]",
};

/** Up to two initials from a display name ("Jynxzi" → "J", "Kai Cenat" → "KC"). */
export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  const letters =
    words.length === 1
      ? [words[0][0]]
      : [words[0][0], words[words.length - 1][0]];
  return letters.join("").toUpperCase();
}

/**
 * A round avatar: the image when there is one and it loads, otherwise the name's initials. The
 * name is the accessible text unless `decorative` (when a name is shown next to it).
 */
export function Avatar({
  src,
  name,
  size = "md",
  decorative = false,
  className = "",
}: {
  src?: string | null;
  name: string;
  size?: AvatarSize;
  decorative?: boolean;
  className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(src) && failedSrc !== src;
  return (
    <span
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative || undefined}
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-elevated font-semibold text-ink-secondary select-none ${SIZE_CLASS[size]} ${className}`}
    >
      {showImage ? (
        // Twitch avatars are small remote images; next/image would need remote config.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src ?? undefined}
          alt=""
          // YouTube's picture server turns away requests that say they come from 127.0.0.1.
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          onError={() => setFailedSrc(src ?? null)}
        />
      ) : (
        <span aria-hidden="true">{initials(name)}</span>
      )}
    </span>
  );
}
