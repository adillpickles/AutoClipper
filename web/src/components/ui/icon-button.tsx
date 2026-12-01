"use client";

import Link, { type LinkProps } from "next/link";
import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  ReactNode,
  Ref,
} from "react";

import { FOCUS_RING, MEDIA_FOCUS_RING } from "./button";
import type { FloatingSide } from "./floating";
import { Tooltip } from "./tooltip";

/**
 * `ghost` for toolbars, `strong` for a ghost button in primary ink at rest (the actions under
 * a results grid cover), `control` for a filled round button, `media` over video.
 */
export type IconButtonVariant = "ghost" | "strong" | "control" | "media";
/** 28, 32, 36 and 44px (`xl`, the clip pop-up's round actions, a comfortable touch target). */
export type IconButtonSize = "sm" | "md" | "lg" | "xl";

const VARIANT_CLASS: Record<IconButtonVariant, string> = {
  ghost: `text-ink-secondary hover:bg-surface-control hover:text-ink-primary aria-expanded:bg-surface-control aria-expanded:text-ink-primary aria-pressed:bg-surface-elevated aria-pressed:text-ink-primary ${FOCUS_RING}`,
  strong: `text-ink-primary hover:bg-surface-control aria-expanded:bg-surface-control aria-pressed:bg-surface-elevated ${FOCUS_RING}`,
  control: `bg-surface-control text-ink-primary hover:bg-surface-elevated aria-expanded:bg-surface-elevated aria-pressed:bg-surface-elevated ${FOCUS_RING}`,
  media: `bg-black/55 text-white backdrop-blur-sm hover:bg-black/75 ${MEDIA_FOCUS_RING}`,
};

const SIZE_CLASS: Record<IconButtonSize, string> = {
  sm: "size-7 [&_svg]:size-3.5",
  md: "size-8 [&_svg]:size-4",
  lg: "size-9 [&_svg]:size-[1.125rem]",
  xl: "size-11 [&_svg]:size-5",
};

export function iconButtonClasses({
  variant = "ghost",
  size = "md",
  className = "",
}: {
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  className?: string;
} = {}): string {
  return [
    "inline-flex shrink-0 items-center justify-center rounded-pill transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45",
    VARIANT_CLASS[variant],
    SIZE_CLASS[size],
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

interface IconButtonOwnProps {
  /** The accessible name; also shown as the tooltip. */
  label: string;
  variant?: IconButtonVariant;
  size?: IconButtonSize;
  /** Show `label` as a tooltip (the default), or not. */
  tooltip?: boolean;
  tooltipSide?: FloatingSide;
  children: ReactNode;
}

export interface IconButtonProps
  extends
    IconButtonOwnProps,
    Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label"> {
  ref?: Ref<HTMLButtonElement>;
}

/** A round icon-only button (download, share, edit, toolbar actions). */
export function IconButton({
  label,
  variant = "ghost",
  size = "md",
  tooltip = true,
  tooltipSide = "top",
  type = "button",
  className,
  children,
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      aria-label={label}
      className={iconButtonClasses({ variant, size, className })}
      {...rest}
    >
      {children}
    </button>
  );
  return tooltip ? (
    <Tooltip content={label} side={tooltipSide}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}

export interface IconLinkProps
  extends
    IconButtonOwnProps,
    Omit<
      AnchorHTMLAttributes<HTMLAnchorElement>,
      "href" | "children" | "aria-label"
    >,
    Pick<LinkProps, "href" | "prefetch" | "replace" | "scroll"> {}

/** An icon-only link styled like `IconButton` (a back arrow, "Open on Twitch"). */
export function IconLink({
  label,
  variant = "ghost",
  size = "md",
  tooltip = true,
  tooltipSide = "top",
  className,
  children,
  ...rest
}: IconLinkProps) {
  const link = (
    <Link
      aria-label={label}
      className={iconButtonClasses({ variant, size, className })}
      {...rest}
    >
      {children}
    </Link>
  );
  return tooltip ? (
    <Tooltip content={label} side={tooltipSide}>
      {link}
    </Tooltip>
  ) : (
    link
  );
}
