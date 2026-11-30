"use client";

import { useLayoutEffect, useRef, type ComponentProps } from "react";

/** The skip link's target. */
export const MAIN_CONTENT_ID = "main-content";

/**
 * A page's `<main>`, the skip link's target. With cacheComponents, Next keeps a page it leaves
 * mounted in a hidden `<Activity>` (#184), so a plain `<main id="main-content">` would leave one
 * copy of the id per kept page. This one holds the id only while its page is showing: React
 * cleans up its layout effect when the page is hidden and runs it again when the page comes back.
 */
export function MainContent({
  className = "",
  children,
  ...rest
}: Omit<ComponentProps<"main">, "id" | "ref">) {
  const ref = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const main = ref.current;
    if (!main) return;
    main.id = MAIN_CONTENT_ID;
    return () => main.removeAttribute("id");
  }, []);

  return (
    <main
      ref={ref}
      id={MAIN_CONTENT_ID}
      tabIndex={-1}
      className={`focus:outline-none ${className}`}
      {...rest}
    >
      {children}
    </main>
  );
}
