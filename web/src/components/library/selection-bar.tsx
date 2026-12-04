"use client";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { CloseIcon, TrashIcon } from "@/components/ui/icons";

/** Select mode's check-square: what the toolbar's Select button shows. */
export function SelectIcon({ className = "size-4" }: { className?: string }) {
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
    >
      <rect x="4" y="4" width="16" height="16" rx="3.5" />
      <path d="m8.5 12.2 2.4 2.4 4.6-5" />
    </svg>
  );
}

/**
 * Select mode's floating bar at the bottom of the window: "3 selected", Select all (or none),
 * and the delete button, which deletes the selection, or clears the whole view once Select all
 * has selected all of it ("Clear all"). With nothing selected it deletes nothing, so a stray
 * click never empties the Library. Escape or × leaves select mode.
 */
export function LibrarySelectionBar({
  count,
  allSelected,
  busy,
  onSelectAll,
  onSelectNone,
  onDelete,
  onClearAll,
  onExit,
}: {
  count: number;
  /** Every analysis in view that can be deleted is selected. */
  allSelected: boolean;
  /** The view is loading (a filter or search just changed), or loading the rest to clear it. */
  busy: boolean;
  onSelectAll: () => void;
  onSelectNone: () => void;
  onDelete: () => void;
  onClearAll: () => void;
  onExit: () => void;
}) {
  const clearing = allSelected && count > 1;
  return (
    // Above a phone's home indicator: the safe-area inset is added to the gap.
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-3 sm:bottom-[calc(1.5rem+env(safe-area-inset-bottom))]">
      <div
        role="region"
        aria-label="Selected analyses"
        className="pointer-events-auto flex max-w-full items-center gap-1 rounded-pill border border-border-strong bg-surface-elevated py-1.5 pr-1.5 pl-1.5 motion-safe:animate-rise-in"
      >
        <IconButton label="Done selecting" size="md" onClick={onExit}>
          <CloseIcon />
        </IconButton>
        <span
          aria-live="polite"
          className="px-1 text-sm font-medium whitespace-nowrap text-ink-primary tabular-nums"
        >
          {count} selected
        </span>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={allSelected && count > 0 ? onSelectNone : onSelectAll}
        >
          {allSelected && count > 0 ? "Select none" : "Select all"}
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={busy || count === 0}
          onClick={clearing ? onClearAll : onDelete}
          className="bg-status-failed-soft px-3.5"
        >
          <TrashIcon />
          {busy
            ? "Loading…"
            : clearing
              ? "Clear all"
              : count === 0
                ? "Delete"
                : `Delete ${count}`}
        </Button>
      </div>
    </div>
  );
}
