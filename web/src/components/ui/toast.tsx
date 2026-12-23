"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AlertCircleIcon, CheckIcon } from "./icons";

export type ToastTone = "neutral" | "done" | "failed";

/** How long a toast stays: about 3 s, a little longer for a failure, which has more to read. */
export const TOAST_MS = 3000;
export const FAILED_TOAST_MS = 5000;
/** With a button, there has to be time to reach it. */
export const ACTION_TOAST_MS = 8000;
/** The most toasts shown at once; an older one gives way to a newer one. */
export const MAX_TOASTS = 3;

/** A button at the end of a toast. Pressing it also closes the toast. */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastEntry {
  id: number;
  text: string;
  tone: ToastTone;
  action?: ToastAction;
}

export interface ToastApi {
  /** Show a short confirmation ("Caption copied.") at the bottom of the window. */
  show: (
    text: string,
    options?: { tone?: ToastTone; action?: ToastAction },
  ) => void;
}

const NO_TOASTS: ToastApi = { show: () => {} };

const ToastContext = createContext<ToastApi>(NO_TOASTS);

/** Shows toasts from anywhere under a `ToastProvider` (a no-op outside one, as in some tests). */
export function useToast(): ToastApi {
  return useContext(ToastContext);
}

function ToastItem({
  entry,
  onDone,
}: {
  entry: ToastEntry;
  onDone: (id: number) => void;
}) {
  const [paused, setPaused] = useState(false);

  // Hovering or being in it with the keyboard keeps it; leaving starts the full time again.
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(
      () => onDone(entry.id),
      entry.action
        ? ACTION_TOAST_MS
        : entry.tone === "failed"
          ? FAILED_TOAST_MS
          : TOAST_MS,
    );
    return () => clearTimeout(timer);
  }, [paused, entry, onDone]);

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="pointer-events-auto flex max-w-full items-start gap-2 rounded-card border border-border-strong bg-surface-elevated px-3.5 py-2.5 text-sm text-ink-primary motion-safe:animate-rise-in"
    >
      {entry.tone === "done" && (
        <CheckIcon
          className="mt-0.5 size-4 shrink-0 text-status-done"
          strokeWidth={2.5}
        />
      )}
      {entry.tone === "failed" && (
        <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-status-failed" />
      )}
      <span className="min-w-0 text-pretty wrap-anywhere">{entry.text}</span>
      {entry.action && (
        <button
          type="button"
          className="shrink-0 cursor-pointer rounded-control font-medium text-accent-soft-ink transition-colors hover:text-ink-primary"
          onClick={() => {
            entry.action?.onClick();
            onDone(entry.id);
          }}
        >
          {entry.action.label}
        </button>
      )}
    </div>
  );
}

/**
 * Short confirmations that come and go ("Caption copied."): one stack at the bottom of the
 * window (centred on phones, on the right from 640px), each toast gone after about 3 s (8 s with
 * a button, such as "Show in Finder"). The
 * stack is a polite live region that's always in the page, so each new toast is announced. Toasts
 * have no shadow, and their rise-in is off under reduced motion.
 *
 * Mounted once in the root layout, so it serves the app pages and the focus pages alike.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextId = useRef(0);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const show = useCallback<ToastApi["show"]>((text, options) => {
    const entry: ToastEntry = {
      id: ++nextId.current,
      text,
      tone: options?.tone ?? "neutral",
      action: options?.action,
    };
    // The same text again replaces the earlier toast (copying twice shows one).
    setToasts((current) =>
      [...current.filter((toast) => toast.text !== text), entry].slice(
        -MAX_TOASTS,
      ),
    );
  }, []);

  const api = useMemo<ToastApi>(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        role="status"
        aria-live="polite"
        data-testid="toasts"
        className="pointer-events-none fixed inset-x-3 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-[90] flex flex-col items-center gap-2 sm:inset-x-auto sm:right-6 sm:bottom-6 sm:max-w-sm sm:items-end"
      >
        {toasts.map((entry) => (
          <ToastItem key={entry.id} entry={entry} onDone={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}
