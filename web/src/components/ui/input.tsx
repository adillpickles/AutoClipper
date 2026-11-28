import type { InputHTMLAttributes, ReactNode, Ref } from "react";

export type InputSize = "sm" | "md" | "lg";

const SIZE_CLASS: Record<InputSize, string> = {
  sm: "h-8 px-2.5 text-sm",
  md: "h-9 px-3 text-sm",
  lg: "h-11 px-4 text-label",
};

export function inputClasses({
  size = "md",
  mono = false,
  fullWidth = true,
  className = "",
}: {
  size?: InputSize;
  mono?: boolean;
  /** Stretch to the container (the default); turn off to size with `className`. */
  fullWidth?: boolean;
  className?: string;
} = {}): string {
  return [
    fullWidth ? "w-full" : "",
    "min-w-0 rounded-control border border-border-strong bg-surface-control text-ink-primary transition-[border-color,background-color] duration-150 placeholder:text-ink-tertiary hover:bg-surface-elevated focus-visible:border-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 aria-invalid:border-status-failed",
    SIZE_CLASS[size],
    mono ? "font-mono tabular-nums" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

export interface InputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "size"
> {
  inputSize?: InputSize;
  mono?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function Input({
  inputSize = "md",
  mono = false,
  className,
  ...rest
}: InputProps) {
  return (
    <input
      className={inputClasses({ size: inputSize, mono, className })}
      {...rest}
    />
  );
}

export function Label({
  htmlFor,
  optional = false,
  children,
  className = "",
}: {
  htmlFor: string;
  optional?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className={`text-sm font-medium text-ink-primary ${className}`}
    >
      {children}
      {optional && (
        <span className="font-normal text-ink-tertiary"> (optional)</span>
      )}
    </label>
  );
}

/** Help text under a control. `tone="error"` is for validation messages (pair with role=alert). */
export function FieldMessage({
  id,
  tone = "hint",
  role,
  children,
  className = "",
}: {
  id?: string;
  tone?: "hint" | "error" | "success";
  role?: "alert" | "status";
  children: ReactNode;
  className?: string;
}) {
  const toneClass =
    tone === "error"
      ? "text-status-failed"
      : tone === "success"
        ? "text-status-done"
        : "text-ink-secondary";
  return (
    <p
      id={id}
      role={role}
      className={`text-sm text-pretty ${toneClass} ${className}`}
    >
      {children}
    </p>
  );
}
