/** Clip markers: score peaks are solid; moments viewers clipped are a ring. */
export function markerTone(
  pick: { fromViewers: boolean },
  active: boolean,
): string {
  if (active) return "bg-primary text-primary-ink";
  return pick.fromViewers
    ? "border-2 border-accent bg-surface-canvas text-accent"
    : "bg-accent text-accent-ink";
}
