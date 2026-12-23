// AutoClipper's own window (Windows, and the Mac one) has no title bar: the page fills it and
// leaves room for the window's buttons. The window says which one it is with
// `<html data-window="windows|mac">`, set before the first paint; a browser sets nothing, and
// then none of this shows. The room is in globals.css (`--window-top`, `-left`, `-right`).

/** The words the Windows window takes from its page. */
export type WindowWord = "minimize" | "maximize" | "close";

/**
 * Runs in <head> before the first paint (see app/layout.tsx).
 *
 * - The window's buttons work from the first moment, before React and even if it fails: one
 *   listener passes a press on. They don't take the focus, like Windows' own.
 * - Scroll bars are the app's own, except where the system's float over the page already (Mac,
 *   phones): styling those would only make them worse.
 */
export const APP_WINDOW_SCRIPT = `(function(){try{var h=document.documentElement;window.autoclipperWindow=h.dataset.window;if(!/Mac|iPhone|iPad|iPod|Android/.test(navigator.userAgent))h.dataset.scrollbars="own";var b=function(e){return e.target instanceof Element&&e.target.closest("[data-window-button]")};document.addEventListener("mousedown",function(e){if(b(e))e.preventDefault()},true);document.addEventListener("click",function(e){var x=b(e),w=window.chrome&&window.chrome.webview;if(x&&w)w.postMessage(x.dataset.windowButton)},true)}catch(e){}})()`;

/**
 * What `APP_WINDOW_SCRIPT` and the window itself (`autoclipperMaximized`, on Windows) noted, for a
 * page that lost its <html> attributes to an error.
 */
export function restoreAppWindow(): void {
  const { autoclipperWindow, autoclipperMaximized } = window as {
    autoclipperWindow?: string;
    autoclipperMaximized?: boolean;
  };
  const html = document.documentElement;
  if (autoclipperWindow) html.dataset.window = autoclipperWindow;
  html.toggleAttribute("data-maximized", autoclipperMaximized === true);
}
