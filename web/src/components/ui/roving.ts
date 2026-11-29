import type { KeyboardEvent } from "react";

/**
 * Arrow-key handling for a single-choice group (radio buttons, segmented toggles, filter chips,
 * thumbnail pickers): ←/↑ and →/↓ move to the previous or next enabled option (wrapping) and
 * select it, Home and End jump to the ends. Returns true when it handled the key.
 */
export function handleRovingKey<T>(
  event: KeyboardEvent<HTMLElement>,
  values: readonly T[],
  current: T,
  onSelect: (value: T) => void,
  isDisabled: (value: T) => boolean = () => false,
): boolean {
  const enabled = values.filter((value) => !isDisabled(value));
  if (enabled.length === 0) return false;
  const index = enabled.indexOf(current);
  let next: T | undefined;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      next = enabled[(index + 1) % enabled.length];
      break;
    case "ArrowLeft":
    case "ArrowUp":
      next = enabled[(index - 1 + enabled.length) % enabled.length];
      break;
    case "Home":
      next = enabled[0];
      break;
    case "End":
      next = enabled[enabled.length - 1];
      break;
    default:
      return false;
  }
  event.preventDefault();
  onSelect(next);
  // Focus follows the selection: the new option is the group's one Tab stop.
  event.currentTarget
    .querySelectorAll<HTMLElement>('[role="radio"]')
    [values.indexOf(next)]?.focus();
  return true;
}
