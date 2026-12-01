import type { ReactNode, SVGProps } from "react";

// The timeline player's own icons, drawn like `components/ui/icons.tsx` (24px grid, stroked in
// `currentColor`, decorative: the button around an icon carries its name).

type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

function icon(name: string, paths: ReactNode) {
  function Icon({ className = "size-4", ...rest }: IconProps) {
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
        {paths}
      </svg>
    );
  }
  Icon.displayName = `${name}Icon`;
  return Icon;
}

/** Previous moment: a bar and a triangle pointing left. */
export const PreviousMomentIcon = icon(
  "PreviousMoment",
  <>
    <path d="M6 5v14" />
    <path d="M18 5.5v13a.5.5 0 0 1-.78.42L8.5 12.42a.5.5 0 0 1 0-.84l8.72-6.5a.5.5 0 0 1 .78.42z" />
  </>,
);

/** Next moment: a triangle pointing right and a bar. */
export const NextMomentIcon = icon(
  "NextMoment",
  <>
    <path d="M18 5v14" />
    <path d="M6 5.5v13a.5.5 0 0 0 .78.42l8.72-6.5a.5.5 0 0 0 0-.84L6.78 5.08A.5.5 0 0 0 6 5.5z" />
  </>,
);

export const VolumeIcon = icon(
  "Volume",
  <>
    <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
    <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
  </>,
);

export const MutedIcon = icon(
  "Muted",
  <>
    <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
    <path d="m16 9.5 5 5m0-5-5 5" />
  </>,
);

export const FullscreenIcon = icon(
  "Fullscreen",
  <>
    <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" />
  </>,
);

/** Open a moment's clip: a vertical frame with an arrow out of it. */
export const OpenClipIcon = icon(
  "OpenClip",
  <>
    <rect x="5" y="3.5" width="10" height="17" rx="2" />
    <path d="M13 12h8m-3-3 3 3-3 3" />
  </>,
);
