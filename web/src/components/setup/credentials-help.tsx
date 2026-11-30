"use client";

import { buttonClasses, type ButtonSize } from "@/components/ui/button";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { TWITCH_CREDENTIALS_DOCS_URL } from "@/lib/api/errors";

/**
 * The way out of a `twitch_credentials_missing` error, the same on the setup and Channels pages:
 * a "How to set them up" link to the docs, and an (i) naming the missing settings, so the
 * message itself stays in plain words.
 */
export function CredentialsHelp({
  missing,
  size = "md",
  variant = "primary",
}: {
  /** The settings to add (`details.missing`). */
  missing: readonly string[];
  size?: ButtonSize;
  variant?: "primary" | "secondary";
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <a
        href={TWITCH_CREDENTIALS_DOCS_URL}
        target="_blank"
        rel="noreferrer"
        className={buttonClasses({ variant, size })}
      >
        How to set them up
        <ExternalLinkIcon className="size-3.5" />
      </a>
      <InfoTip label="Which settings are missing">
        Set {missing.join(" and ")} in the .env file in AutoClipper&apos;s
        folder, then restart AutoClipper.
      </InfoTip>
    </span>
  );
}
