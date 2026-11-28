"use client";

import { useEffect, useRef, type Ref } from "react";

import { CloseIcon, SearchIcon } from "./icons";

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
  );
}

/**
 * A rounded search box: a magnifier, the field and a clear button once there's text. There is
 * no submit button; results follow the text. Escape clears it. With `shortcut`, pressing `/`
 * anywhere on the page (outside another field) focuses it.
 */
export function SearchField({
  label,
  value,
  onChange,
  placeholder = "Search",
  shortcut = false,
  id,
  name,
  ref,
  className = "",
}: {
  /** The accessible name ("Search analyses"). */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  shortcut?: boolean;
  id?: string;
  name?: string;
  ref?: Ref<HTMLInputElement>;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!shortcut) return;
    function keydown(event: KeyboardEvent) {
      if (
        event.key === "/" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isTypingTarget(event.target)
      ) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    }
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [shortcut]);

  function setRefs(node: HTMLInputElement | null) {
    inputRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }

  return (
    <div
      className={`relative flex h-9 min-w-0 items-center rounded-pill bg-surface-control text-ink-primary transition-colors focus-within:bg-surface-elevated focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus-ring hover:bg-surface-elevated ${className}`}
    >
      <SearchIcon className="pointer-events-none absolute left-3 size-4 text-ink-tertiary" />
      <input
        ref={setRefs}
        id={id}
        name={name}
        type="search"
        aria-label={label}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value !== "") {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        className={`h-full w-full min-w-0 bg-transparent pl-9 text-sm outline-none placeholder:text-ink-tertiary ${
          value ? "pr-9" : "pr-4"
        }`}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          className="absolute right-1.5 inline-flex size-6 items-center justify-center rounded-pill text-ink-tertiary transition-colors hover:bg-surface-control hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <CloseIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}
