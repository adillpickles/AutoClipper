import type { SVGProps } from "react";

/** The Channels page's own icons, drawn like the shared ones (24px grid, `currentColor`). */
type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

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
