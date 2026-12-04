// "New" in the sidebar (#10 of the demo QA): it opens the start page with its link box focused,
// from any page, so it isn't just a second Home. The click asks for focus here; the start page
// takes it when it shows (a page kept in a hidden <Activity> runs its effects again then), or at
// once when it's already on screen.

/** Fired on `window` when "New" is pressed, for a start page that's already showing. */
export const LINK_FOCUS_EVENT = "autoclipper:focus-link";

let pending = false;

/** Ask the start page to focus its link box (now, or as soon as it shows). */
export function requestLinkFocus(): void {
  pending = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(LINK_FOCUS_EVENT));
  }
}

/** Whether focus was asked for and not yet taken; taking it clears the request. */
export function takeLinkFocus(): boolean {
  const asked = pending;
  pending = false;
  return asked;
}
