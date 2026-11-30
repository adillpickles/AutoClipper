// One icon per progress step (#307), drawn like the app's own icons (`components/ui/icons`):
// 24px grid, stroked in `currentColor`, decorative. Chat and Audio are new here; the others
// are the shared ones.

import type { ComponentType, ReactNode } from "react";

import {
  ScissorsIcon,
  SearchIcon,
  SparkIcon,
  type IconProps,
} from "@/components/ui/icons";

import type { StepKey } from "./steps";

function StrokeIcon({
  className = "size-4",
  children,
  ...rest
}: IconProps & { children: ReactNode }) {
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
      {children}
    </svg>
  );
}

/** A speech bubble with two lines of chat. */
export function ChatIcon(props: IconProps) {
  return (
    <StrokeIcon {...props}>
      <path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-7.5L7 20.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5z" />
      <path d="M8 10h8M8 13h5" />
    </StrokeIcon>
  );
}

/** A short waveform. */
export function WaveformIcon(props: IconProps) {
  return (
    <StrokeIcon {...props}>
      <path d="M4 10.5v3M8 7v10M12 4.5v15M16 8v8M20 10.5v3" />
    </StrokeIcon>
  );
}

export const STEP_ICONS: Readonly<Record<StepKey, ComponentType<IconProps>>> = {
  fetch: SearchIcon,
  chat: ChatIcon,
  audio: WaveformIcon,
  analyze: SparkIcon,
  render: ScissorsIcon,
};
