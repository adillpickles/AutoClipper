"use client";

import Link from "next/link";
import { createContext, Fragment, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { FOCUS_RING } from "@/components/ui/button";

/** The top bar's left-hand slot, filled by pages through `TopBarTitle`. */
export const TopBarSlotContext = createContext<HTMLElement | null>(null);

/**
 * Puts `children` (usually `Breadcrumbs`) in the top bar's left-hand slot while the page is
 * mounted. Render it anywhere inside a page under the app shell:
 *
 *   <TopBarTitle>
 *     <Breadcrumbs items={[{ label: "Library", href: "/library" }, { label: title }]} />
 *   </TopBarTitle>
 *
 * The slot fills after hydration. Pages that don't render one leave it empty (pages never
 * restate their own name; the browser tab title still says it).
 */
export function TopBarTitle({ children }: { children: ReactNode }) {
  const slot = useContext(TopBarSlotContext);
  return slot ? createPortal(children, slot) : null;
}

export interface Crumb {
  label: string;
  /** Omit on the last crumb, the current page. */
  href?: string;
  /** A small leading picture: a channel avatar or a thumbnail on the current page. */
  icon?: ReactNode;
}

/** "Library / Synthetic stream 1": earlier crumbs are links, the last one is the page. */
export function Breadcrumbs({ items }: { items: readonly Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <Fragment key={`${index}-${item.label}`}>
              {index > 0 && (
                <li aria-hidden="true" className="shrink-0 text-ink-tertiary">
                  /
                </li>
              )}
              <li
                className={
                  last
                    ? "flex min-w-0 items-center gap-1.5"
                    : "flex shrink-0 items-center gap-1.5"
                }
              >
                {item.icon && (
                  <span aria-hidden="true" className="inline-flex shrink-0">
                    {item.icon}
                  </span>
                )}
                {item.href && !last ? (
                  <Link
                    href={item.href}
                    className={`rounded-[4px] text-ink-secondary transition-colors hover:text-ink-primary ${FOCUS_RING}`}
                  >
                    {item.label}
                  </Link>
                ) : (
                  <span
                    aria-current={last ? "page" : undefined}
                    className="truncate font-medium text-ink-primary"
                  >
                    {item.label}
                  </span>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
