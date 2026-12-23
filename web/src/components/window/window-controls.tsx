import type { ReactNode } from "react";

import type { WindowWord } from "@/lib/app-window";

/**
 * Minimize, maximize and close for AutoClipper's Windows window, which has no title bar of its
 * own. Always in the page and above everything in it, dialogs included; globals.css shows them
 * only in that window. `APP_WINDOW_SCRIPT` passes a press on, so they don't wait for React. Not
 * Tab stops, like Windows' own: the keyboard has Alt+F4 and Win+arrows.
 */
export function WindowControls() {
  return (
    <div className="window-controls" data-window-controls="">
      <WindowButton word="minimize" label="Minimize">
        <path d="M0 5.5h10" />
      </WindowButton>
      <WindowButton
        word="maximize"
        label={
          <>
            <span className="window-normal">Maximize</span>
            <span className="window-maximized">Restore</span>
          </>
        }
      >
        <rect
          className="window-normal"
          x="0.5"
          y="0.5"
          width="9"
          height="9"
          rx="1.5"
        />
        <g className="window-maximized">
          <rect x="0.5" y="2.5" width="7" height="7" rx="1.25" />
          <path d="M2.7 .5h5.05A1.75 1.75 0 0 1 9.5 2.25V7.3" />
        </g>
      </WindowButton>
      <WindowButton word="close" label="Close">
        <path d="M.4.4l9.2 9.2M9.6.4L.4 9.6" />
      </WindowButton>
    </div>
  );
}

function WindowButton({
  word,
  label,
  children,
}: {
  word: WindowWord;
  label: ReactNode;
  children: ReactNode;
}) {
  return (
    <button type="button" tabIndex={-1} data-window-button={word}>
      <span className="sr-only">{label}</span>
      <svg
        viewBox="0 0 10 10"
        width="10"
        height="10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
        aria-hidden="true"
      >
        {children}
      </svg>
    </button>
  );
}
