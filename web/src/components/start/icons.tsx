import type { IconProps } from "@/components/ui/icons";

// Icons only the start and setup pages use, drawn like the shared set (`components/ui/icons`):
// a 24px grid, stroked in `currentColor`, decorative.

function svgProps(className: string) {
  return {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    className: `shrink-0 ${className}`,
  };
}

/** Go on: the link box's submit. */
export function ArrowRightIcon({ className = "size-4", ...rest }: IconProps) {
  return (
    <svg {...svgProps(className)} {...rest}>
      <path d="M5 12h14m-6-6 6 6-6 6" />
    </svg>
  );
}
