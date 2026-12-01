// Bringing the Timeline view into place when it's shown (#309): the results header and toolbar
// sit above it, so on a laptop or a phone the player would fill the first screen and the track
// would start below it. The view scrolls once, so its top sits just under the app's top bar and
// the player, its bar and the track are all on screen together (the player's height is capped by
// the viewport for that, in `vod-player.tsx`).

/** The app shell's top bar (`h-12`): the view's top goes just under it. */
export const TOP_BAR_PX = 48;

/** Air between the top bar and the view. */
export const PLACEMENT_MARGIN_PX = 12;

/**
 * How far to scroll (px, for `window.scrollBy`) so the player and the whole track are on screen,
 * or `null` when they already are. It scrolls only as far as the track's bottom needs, so as much
 * as fits above the view (the results toolbar) stays in sight, but never so far that the view's
 * top goes under the top bar. Inputs are viewport pixels: the view's top and the track's bottom.
 */
export function placementScroll({
  viewTop,
  trackBottom,
  viewportHeight,
  topBarPx = TOP_BAR_PX,
  marginPx = PLACEMENT_MARGIN_PX,
}: {
  viewTop: number;
  trackBottom: number;
  viewportHeight: number;
  topBarPx?: number;
  marginPx?: number;
}): number | null {
  if (viewTop >= topBarPx && trackBottom <= viewportHeight) return null;
  // The most it may scroll: the view's top just under the top bar.
  const toTop = viewTop - topBarPx - marginPx;
  // What the track's bottom needs.
  const toTrack = trackBottom + marginPx - viewportHeight;
  const delta = toTrack > 0 ? Math.min(toTrack, toTop) : toTop;
  return Math.abs(delta) < 1 ? null : delta;
}
