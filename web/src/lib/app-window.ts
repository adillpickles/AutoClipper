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

// The Mac window (packaging/macos) also has a menu bar, a folder picker and says where a download
// went. It tells the page with an `autoclipper:window` event and hears back through
// `webkit.messageHandlers`. A browser and the Windows window have none of this.

/** Fired on `window` by the Mac window, with a `WindowMessage` as its `detail`. */
export const WINDOW_MESSAGE_EVENT = "autoclipper:window";

export type WindowMessage =
  /** A menu item: show this page of the app. */
  | { type: "open"; path: string }
  /** A download is finished. `id` is what `showInFinder` takes. */
  | { type: "saved"; name: string; folder: string; id: number };

interface MacWindow {
  window?: { postMessage: (message: { reveal: number }) => void };
  chooseFolder?: {
    postMessage: (startIn: string) => Promise<string | null>;
  };
}

function macWindow(): MacWindow | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { webkit?: { messageHandlers?: MacWindow } }).webkit
    ?.messageHandlers;
}

/** Open the folder a saved file is in, with the file selected. */
export function showInFinder(id: number): void {
  macWindow()?.window?.postMessage({ reveal: id });
}

/** Whether `chooseFolder` can ask: only AutoClipper's own Mac window has a folder picker. */
export function canChooseFolder(): boolean {
  return macWindow()?.chooseFolder !== undefined;
}

/** Let the user pick a folder, starting at `startIn`. `null` when they choose Cancel. */
export async function chooseFolder(startIn: string): Promise<string | null> {
  return (await macWindow()?.chooseFolder?.postMessage(startIn)) ?? null;
}

/** Whether this is a Mac, for examples of paths. */
export function onMac(): boolean {
  return (
    typeof navigator !== "undefined" && /Macintosh/.test(navigator.userAgent)
  );
}
