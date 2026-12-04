"use client";

import Link from "next/link";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import {
  useDismiss,
  useFloatingPosition,
  useMounted,
  type FloatingAlign,
  type FloatingSide,
} from "./floating";
import { CheckIcon } from "./icons";
import {
  FLOATING_PANEL,
  returnFocusForTab,
  type FloatingTriggerProps,
} from "./popover";

const ITEM_SELECTOR = '[role^="menuitem"]:not([aria-disabled="true"])';

const MenuContext = createContext<{ close: () => void } | null>(null);

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  return menu
    ? Array.from(menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR))
    : [];
}

/**
 * A menu of actions behind a button (the ⋯ menu, Download ▾, a layout picker with check marks).
 * Keyboard: Enter, Space or ↓ on the button opens it on the first item and ↑ on the last; ↑/↓
 * move (wrapping), Home/End jump, typing a letter jumps to the next item starting with it,
 * Enter or Space activates, Escape closes, and Tab closes and moves on. Focus returns to the
 * button whenever the menu closes. `matchTriggerWidth` makes it at least as wide as its button
 * (a dropdown such as the setup page's preset picker).
 */
export function Menu({
  trigger,
  label,
  side = "bottom",
  align = "end",
  matchTriggerWidth = false,
  className = "",
  children,
}: {
  trigger: (props: FloatingTriggerProps) => ReactNode;
  /** The menu's accessible name, usually the button's label. */
  label: string;
  side?: FloatingSide;
  align?: FloatingAlign;
  matchTriggerWidth?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  // The button's width when the menu opened, for `matchTriggerWidth`.
  const [triggerWidth, setTriggerWidth] = useState<number | null>(null);
  // Which item takes focus when the menu opens.
  const [initialFocus, setInitialFocus] = useState<"first" | "last">("first");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useFloatingPosition(open, triggerRef, menuRef, side, align, 6);
  useDismiss(open, [triggerRef, menuRef], (reason) => {
    setOpen(false);
    if (reason === "escape") triggerRef.current?.focus();
  });

  useEffect(() => {
    if (!open) return;
    const items = menuItems(menuRef.current);
    const target = initialFocus === "last" ? items[items.length - 1] : items[0];
    (target ?? menuRef.current)?.focus({ preventScroll: true });
  }, [open, initialFocus, mounted]);

  function openAt(position: "first" | "last") {
    setInitialFocus(position);
    if (matchTriggerWidth) {
      setTriggerWidth(triggerRef.current?.offsetWidth ?? null);
    }
    setOpen(true);
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (
      event.key === "ArrowDown" ||
      event.key === "Enter" ||
      event.key === " "
    ) {
      event.preventDefault();
      openAt("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openAt("last");
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Keys from a nested overlay (a portal, so React bubbles them here) are its own business.
    if (!menuRef.current?.contains(event.target as Node)) return;
    const items = menuItems(menuRef.current);
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (next: number) => {
      event.preventDefault();
      items[(next + items.length) % items.length]?.focus();
    };
    switch (event.key) {
      case "ArrowDown":
        focusAt(index + 1);
        return;
      case "ArrowUp":
        focusAt(index < 0 ? items.length - 1 : index - 1);
        return;
      case "Home":
        focusAt(0);
        return;
      case "End":
        focusAt(items.length - 1);
        return;
      case "Tab":
        setOpen(false);
        returnFocusForTab(triggerRef.current, event);
        return;
    }
    if (
      event.key.length === 1 &&
      /\S/.test(event.key) &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const key = event.key.toLowerCase();
      for (let step = 1; step <= items.length; step += 1) {
        const candidate = items[(index + step) % items.length];
        if (candidate.textContent?.trim().toLowerCase().startsWith(key)) {
          event.preventDefault();
          candidate.focus();
          return;
        }
      }
    }
  }

  return (
    <>
      {trigger({
        ref: triggerRef,
        onClick: () => (open ? setOpen(false) : openAt("first")),
        onKeyDown: handleTriggerKeyDown,
        "aria-expanded": open,
        "aria-controls": open ? id : undefined,
        "aria-haspopup": "menu",
      })}
      {mounted &&
        open &&
        createPortal(
          <MenuContext.Provider value={{ close }}>
            <div
              ref={menuRef}
              id={id}
              role="menu"
              aria-label={label}
              data-floating-panel=""
              tabIndex={-1}
              onKeyDown={handleMenuKeyDown}
              className={`${FLOATING_PANEL} flex min-w-44 flex-col p-1 ${className}`}
              style={
                matchTriggerWidth && triggerWidth
                  ? { minWidth: triggerWidth }
                  : undefined
              }
            >
              {children}
            </div>
          </MenuContext.Provider>,
          document.body,
        )}
    </>
  );
}

const ITEM_CLASS =
  "flex min-h-8 w-full cursor-default items-center gap-2.5 rounded-control px-2.5 text-left text-sm text-ink-primary outline-none select-none focus:bg-white/[0.07] hover:bg-white/[0.07] aria-disabled:cursor-not-allowed aria-disabled:text-ink-tertiary aria-disabled:hover:bg-transparent";

/**
 * One action in a `Menu`. Pass `href` for navigation (`external` opens a new tab), `checked`
 * for a choice among several (it shows a check mark and is announced as a radio item), and
 * `tone="danger"` for destructive actions.
 */
export function MenuItem({
  onSelect,
  href,
  external = false,
  icon,
  checked,
  disabled = false,
  tone = "default",
  children,
}: {
  onSelect?: () => void;
  href?: string;
  external?: boolean;
  icon?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  tone?: "default" | "danger";
  children: ReactNode;
}) {
  const menu = useContext(MenuContext);
  const role = checked === undefined ? "menuitem" : "menuitemradio";
  const className = `${ITEM_CLASS} ${tone === "danger" ? "text-status-failed" : ""}`;

  const body = (
    <>
      {icon && (
        <span aria-hidden="true" className="text-ink-secondary">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {checked && <CheckIcon className="size-4 text-ink-primary" />}
    </>
  );

  function activate() {
    if (disabled) return;
    onSelect?.();
    menu?.close();
  }

  if (href && !disabled) {
    return (
      <Link
        href={href}
        role={role}
        tabIndex={-1}
        aria-checked={checked}
        className={className}
        onClick={() => {
          onSelect?.();
          menu?.close();
        }}
        onKeyDown={(event) => {
          if (event.key === " ") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
        {...(external ? { target: "_blank", rel: "noreferrer" } : {})}
      >
        {body}
      </Link>
    );
  }

  return (
    <div
      role={role}
      tabIndex={-1}
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      className={className}
      onClick={activate}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      }}
    >
      {body}
    </div>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-border-subtle" />;
}

/** A quiet heading above a group of items ("Current layout"). */
export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <div
      role="presentation"
      className="px-2.5 pt-1.5 pb-1 text-2xs font-medium text-ink-secondary"
    >
      {children}
    </div>
  );
}
