"use client";

import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/ui/info-tip";
import { FieldMessage, Input, inputClasses } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { getApiClient, requestErrorMessage } from "@/lib/api/client";
import type { AiHelperSettings, AiProvider } from "@/lib/api/types";

/**
 * The optional AI helper (#385, contract § 9.11): off by default. With the user's own key it
 * writes a one-line summary for each top clip and may nudge near-ties in the ranking. Text only
 * ever leaves the computer while it's on. The key goes to the server once and never comes back:
 * the field stays empty after a save and the page only knows a key is saved.
 */
export function AiHelperSection({
  initial,
  mock,
}: {
  initial: AiHelperSettings;
  /** Browser mock mode: the switch and field work, but nothing can be checked. */
  mock: boolean;
}) {
  const id = useId();
  const [settings, setSettings] = useState(initial);
  const [provider, setProvider] = useState<AiProvider["provider"]>(
    initial.provider,
  );
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"saving" | "checking" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const providerInfo =
    settings.providers.find((p) => p.provider === provider) ??
    settings.providers[0];
  const providerName = providerInfo?.label ?? "the provider";

  async function save(enabled: boolean, apiKey?: string) {
    setBusy("saving");
    setError("");
    setNotice(null);
    try {
      const saved = await getApiClient().updateAiHelper({
        enabled,
        provider,
        ...(apiKey === undefined ? {} : { api_key: apiKey }),
      });
      setSettings(saved);
      // A key that wasn't sent (turning it off) stays in the field to be saved or tested.
      if (apiKey !== undefined) setKey("");
      setNotice({
        ok: true,
        text: !saved.key_saved
          ? "Key removed. The AI helper is off."
          : saved.enabled
            ? "Saved. New analyses use the AI helper."
            : "Saved. The AI helper is off.",
      });
    } catch (reason) {
      setError(requestErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    setBusy("checking");
    setError("");
    setNotice(null);
    try {
      const result = await getApiClient().checkAiKey({
        provider,
        ...(key.trim() ? { api_key: key.trim() } : {}),
      });
      setNotice({ ok: result.ok, text: result.message });
    } catch (reason) {
      setError(requestErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }

  const typedKey = key.trim();
  const off = busy !== null;
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex max-w-3xl flex-col gap-4"
    >
      <div className="flex min-h-6 items-center gap-3">
        <h2
          id={`${id}-title`}
          className="text-title font-semibold text-ink-primary"
        >
          AI helper
        </h2>
        <InfoTip label="About the AI helper">
          When it&apos;s on, each new analysis sends the text of the clips it
          shows, up to 20 (the chat messages and, if one was made, the
          transcript), to {providerName} with your key. It sends at most 4
          requests and waits at most 35 seconds. Back come a one-line summary
          for each clip card and a small nudge that can only swap clips that
          scored nearly the same. Audio, video, file paths and chatter names are
          never sent. The key is saved only in AutoClipper&apos;s data folder on
          this computer.
        </InfoTip>
        <Switch
          className="ml-auto"
          checked={settings.enabled}
          disabled={off || (!settings.key_saved && !typedKey)}
          // Turning it off never sends the typed key: off must work even when that key is
          // malformed (the server would refuse the whole change) and mustn't replace the saved one.
          onCheckedChange={(enabled) =>
            void save(enabled, enabled ? typedKey || undefined : undefined)
          }
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-about`}
        />
      </div>
      <p id={`${id}-about`} className="text-sm text-pretty text-ink-secondary">
        Off by default. Uses your own {providerName} key for better clip
        summaries. Clip text leaves this computer only while it&apos;s on.
      </p>

      <form
        className="flex flex-col gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!off && typedKey) void save(true, typedKey);
        }}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {settings.providers.length > 1 ? (
            <select
              aria-label="Provider"
              value={provider}
              disabled={off}
              onChange={(event) =>
                setProvider(event.target.value as AiProvider["provider"])
              }
              className={inputClasses({
                fullWidth: false,
                className: "sm:w-56",
              })}
            >
              {settings.providers.map((p) => (
                <option key={p.provider} value={p.provider}>
                  {p.model_label}
                </option>
              ))}
            </select>
          ) : (
            <span className="shrink-0 text-sm text-ink-secondary sm:w-44">
              {providerInfo?.model_label}
            </span>
          )}
          <Input
            id={`${id}-key`}
            type="password"
            aria-label={`${providerName} API key`}
            value={key}
            onChange={(event) => setKey(event.target.value)}
            placeholder={
              settings.key_saved
                ? "Key saved. Paste a new one to replace it"
                : "Paste your API key"
            }
            spellCheck={false}
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-status${error ? ` ${id}-error` : ""}`}
          />
        </div>
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Button
            variant="ghost"
            disabled={off || !settings.key_saved}
            onClick={() => void save(false, "")}
          >
            Remove key
          </Button>
          <Button
            variant="ghost"
            disabled={off || mock || (!typedKey && !settings.key_saved)}
            onClick={() => void check()}
          >
            {busy === "checking" ? "Testing…" : "Test key"}
          </Button>
          <Button type="submit" variant="secondary" disabled={off || !typedKey}>
            {busy === "saving" ? "Saving…" : "Save and turn on"}
          </Button>
        </div>
        {error && (
          <FieldMessage id={`${id}-error`} role="alert" tone="error">
            {error}
          </FieldMessage>
        )}
        <div
          id={`${id}-status`}
          role="status"
          className="flex flex-col gap-1 text-sm empty:hidden"
        >
          {mock && (
            <p className="text-ink-secondary">
              Connect to the local backend to test a key.
            </p>
          )}
          {notice && (
            <p
              className={notice.ok ? "text-status-done" : "text-status-failed"}
            >
              {notice.text}
            </p>
          )}
        </div>
      </form>
    </section>
  );
}
