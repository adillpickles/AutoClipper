"use client";

// The Twitch keys form (#355), the same on the welcome screen and in Settings: where to get the
// keys (three short steps), the two fields, and "Save and check", which asks Twitch before
// anything is saved (`PUT /settings/twitch`).

import { useId, useState, type FormEvent } from "react";

import { Button, buttonClasses } from "@/components/ui/button";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { FieldMessage, Input, Label } from "@/components/ui/input";
import { Spinner } from "@/components/ui/progress";
import { getApiClient, requestErrorMessage } from "@/lib/api/client";
import type { PreflightReport } from "@/lib/api/types";

/** Twitch's page for registering an app. */
export const TWITCH_CONSOLE_URL = "https://dev.twitch.tv/console/apps/create";

/** What to fill in on Twitch's "Register Your Application" form. */
const REGISTER_FIELDS: readonly (readonly [string, string])[] = [
  ["Name", "anything, e.g. My AutoClipper"],
  ["OAuth Redirect URLs", "http://localhost"],
  ["Category", "Analytics Tool"],
  ["Client Type", "Confidential"],
];

/** The three steps to get the keys, as numbered cards. */
export function TwitchKeysGuide() {
  return (
    <ol className="grid gap-2 text-sm sm:grid-cols-3">
      <li className="flex flex-col gap-2 rounded-card bg-surface-control p-3">
        <StepNumber n={1} />
        <span className="text-ink-primary">
          Open Twitch&apos;s console and sign in.
        </span>
        <a
          href={TWITCH_CONSOLE_URL}
          target="_blank"
          rel="noreferrer"
          className={buttonClasses({
            variant: "secondary",
            size: "sm",
            // Elevated: the card behind it is already the control colour.
            className: "self-start bg-surface-elevated",
          })}
        >
          Open Twitch
          <ExternalLinkIcon className="size-3.5" />
        </a>
      </li>
      <li className="flex flex-col gap-2 rounded-card bg-surface-control p-3">
        <StepNumber n={2} />
        <span className="text-ink-primary">Register an app with:</span>
        <dl className="flex flex-col gap-1 text-2xs">
          {REGISTER_FIELDS.map(([name, value]) => (
            <div key={name} className="flex flex-col">
              <dt className="text-ink-tertiary">{name}</dt>
              <dd className="[overflow-wrap:anywhere] text-ink-primary">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </li>
      <li className="flex flex-col gap-2 rounded-card bg-surface-control p-3">
        <StepNumber n={3} />
        <span className="text-ink-primary">
          Click <b>Manage</b>, copy the Client ID, then click <b>New Secret</b>{" "}
          and copy it too.
        </span>
      </li>
    </ol>
  );
}

function StepNumber({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-6 place-items-center rounded-pill bg-accent-soft text-2xs font-semibold text-accent-soft-ink"
    >
      {n}
    </span>
  );
}

/**
 * The two fields and "Save and check". On success the secret field clears and `onSaved` gets
 * the fresh setup checks.
 */
export function TwitchKeysForm({
  onSaved,
  submitLabel = "Save and check",
  centered = false,
}: {
  onSaved: (report: PreflightReport) => void;
  submitLabel?: string;
  /** The button as the one main action of a screen (the welcome screen). */
  centered?: boolean;
}) {
  const idField = useId();
  const secretField = useId();
  const errorId = useId();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ready = clientId.trim() !== "" && secret.trim() !== "";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      const report = await getApiClient().saveTwitchKeys({
        client_id: clientId.trim(),
        client_secret: secret.trim(),
      });
      setSecret("");
      onSaved(report);
    } catch (reason) {
      setError(requestErrorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-3"
      aria-describedby={error ? errorId : undefined}
      data-testid="twitch-keys-form"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={idField}>Client ID</Label>
          <Input
            id={idField}
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            mono
            aria-invalid={error !== null}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={secretField}>Client Secret</Label>
          <Input
            id={secretField}
            type="password"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            mono
            aria-invalid={error !== null}
          />
        </div>
      </div>
      <div
        className={
          centered
            ? "mt-4 flex flex-col items-center gap-3 text-center"
            : "flex flex-wrap items-center gap-3"
        }
      >
        <Button
          type="submit"
          size={centered ? "lg" : "sm"}
          disabled={!ready || saving}
        >
          {saving && <Spinner className="size-3.5" />}
          {saving ? "Checking with Twitch…" : submitLabel}
        </Button>
        {error && (
          <FieldMessage id={errorId} tone="error" role="alert">
            {error}
          </FieldMessage>
        )}
      </div>
    </form>
  );
}
