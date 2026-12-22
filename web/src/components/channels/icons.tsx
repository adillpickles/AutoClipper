import type { SVGProps } from "react";

import { Avatar, type AvatarSize } from "@/components/ui/avatar";
import { isYouTubeChannel } from "@/lib/api/channel";
import type { TrackedChannel } from "@/lib/tracked-channels";

/** The Channels page's own icons, drawn like the shared ones (24px grid, `currentColor`). */
type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

const MARK_SIZE: Partial<Record<AvatarSize, string>> = {
  lg: "size-4",
  xl: "size-5",
  "2xl": "size-5",
};

/** A tracked channel's picture with a small mark for the site it's on. */
export function ChannelAvatar({
  channel,
  size,
}: {
  channel: TrackedChannel;
  size: "lg" | "xl" | "2xl";
}) {
  const youtube = isYouTubeChannel(channel.login);
  return (
    <span className="relative inline-flex shrink-0">
      <Avatar
        src={channel.profile_image_url}
        name={channel.display_name}
        size={size}
        decorative
      />
      <svg
        viewBox="0 0 20 20"
        role="img"
        aria-label={youtube ? "YouTube" : "Twitch"}
        className={`absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-surface-canvas ${MARK_SIZE[size]}`}
      >
        <rect width="20" height="20" fill={youtube ? "#e60023" : "#8b3dff"} />
        {youtube ? (
          <path d="M7.5 5.75v8.5L14.5 10z" fill="#ffffff" />
        ) : (
          <path
            d="M5.5 4.75h9v6.5l-2.5 2.5h-2.25L7.75 15.5v-1.75H5.5zM9 7.25v3M12 7.25v3"
            fill="none"
            stroke="#ffffff"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}
      </svg>
    </span>
  );
}

/** A wand with sparks: find a VOD's moments now ("Process", "Process all"). */
export function WandIcon({ className = "size-4", ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
      {...rest}
    >
      <path d="m4 20 11-11" />
      <path d="m13 7 4 4" />
      <path d="M18.5 2.5v4M16.5 4.5h4" />
      <path d="M20 12.5v2.5M18.75 13.75h2.5" />
      <path d="M9.5 3v2.5M8.25 4.25h2.5" />
    </svg>
  );
}
