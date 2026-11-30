import type { ReactNode, SVGProps } from "react";

// The timeline toolbar's own icons, drawn like `components/ui/icons.tsx` (24px grid, stroked in
// `currentColor`, decorative).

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

/** Set the start at the playhead: a bracket opening to the right of a line. */
export const MarkInIcon = icon(
  "MarkIn",
  <>
    <path d="M9 5H6v14h3" />
    <path d="M13 12h6m-3-3 3 3-3 3" />
  </>,
);

/** Set the end at the playhead. */
export const MarkOutIcon = icon(
  "MarkOut",
  <>
    <path d="M15 5h3v14h-3" />
    <path d="M11 12H5m3-3-3 3 3 3" />
  </>,
);

export const ZoomOutIcon = icon(
  "ZoomOut",
  <>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="m15 15 4.5 4.5M8 10.5h5" />
  </>,
);

export const ZoomInIcon = icon(
  "ZoomIn",
  <>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="m15 15 4.5 4.5M8 10.5h5M10.5 8v5" />
  </>,
);
