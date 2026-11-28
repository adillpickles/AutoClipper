import Link, { type LinkProps } from "next/link";
import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  ReactNode,
  Ref,
} from "react";

/**
 * `primary` is the one solid main action on a screen (a white pill). `secondary` is every other
 * action, `ghost` is for toolbars, `danger` is red text (never a solid red button). `subtle`
 * and `media` are kept for older screens: a quieter secondary, and a translucent pill over
 * video.
 */
export type ButtonVariant =
  "primary" | "secondary" | "subtle" | "ghost" | "danger" | "media";

export type ButtonSize = "sm" | "md" | "lg";

/** Focus ring shared by every interactive primitive: an outline, so it needs no offset color. */
export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring";

/** The focus ring for controls drawn over video and thumbnails. */
export const MEDIA_FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring-media";

const BASE =
  "inline-flex items-center justify-center gap-1.5 rounded-pill font-medium whitespace-nowrap transition-[background-color,color,opacity] duration-150 ease-out select-none disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45";

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary: `bg-primary text-primary-ink font-semibold hover:bg-primary-hover disabled:hover:bg-primary ${FOCUS_RING}`,
  secondary: `bg-surface-control text-ink-primary hover:bg-surface-elevated disabled:hover:bg-surface-control ${FOCUS_RING}`,
  subtle: `bg-surface-control text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary ${FOCUS_RING}`,
  ghost: `text-ink-secondary hover:bg-surface-control hover:text-ink-primary ${FOCUS_RING}`,
  danger: `text-status-failed hover:bg-status-failed-soft ${FOCUS_RING}`,
  media: `bg-black/55 text-white backdrop-blur-sm hover:bg-black/75 ${MEDIA_FOCUS_RING}`,
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-sm",
  md: "h-9 px-4 text-sm",
  lg: "h-10 px-5 text-label",
};

export function buttonClasses({
  variant = "primary",
  size = "md",
  className = "",
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
} = {}): string {
  return [BASE, VARIANT_CLASS[variant], SIZE_CLASS[size], className]
    .filter(Boolean)
    .join(" ");
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = "primary",
  size = "md",
  type = "button",
  className,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClasses({ variant, size, className })}
      {...rest}
    />
  );
}

export interface ButtonLinkProps
  extends
    Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">,
    Pick<LinkProps, "href" | "prefetch" | "replace" | "scroll"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  children: ReactNode;
}

export function ButtonLink({
  variant = "primary",
  size = "md",
  className,
  children,
  ...rest
}: ButtonLinkProps) {
  return (
    <Link className={buttonClasses({ variant, size, className })} {...rest}>
      {children}
    </Link>
  );
}

/** Inline text link for links inside sentences. */
export const TEXT_LINK = `font-medium text-ink-primary underline decoration-ink-tertiary/60 underline-offset-[3px] transition-colors hover:decoration-ink-primary rounded-[3px] ${FOCUS_RING}`;
