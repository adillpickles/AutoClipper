"use client";

import { useId, useState } from "react";

import { Button, buttonClasses } from "@/components/ui/button";
import { DownloadIcon } from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { FieldMessage, Input } from "@/components/ui/input";
import { getApiClient, requestErrorMessage } from "@/lib/api/client";
import type { AppSettings, OutputCopy } from "@/lib/api/types";
import { DOWNLOAD_URL, SAMPLE_NOTES } from "@/lib/sample-mode";

/** What the in-browser mock answers: it has no files to copy. */
const MOCK_MESSAGE = "Connect to the local backend to choose an output folder.";

function LastCopy({ copy }: { copy: OutputCopy }) {
  const what = copy.kind === "export" ? "clip" : "highlights video";
  if (copy.state === "copied") {
    return (
      <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 wrap-anywhere">
        <span>Last saved {what}:</span>
        <span className="text-ink-primary tabular-nums">{copy.filename}</span>
      </p>
    );
  }
  return (
    <p className="text-status-failed">
      The last {what} wasn&apos;t saved to the folder. {copy.message}
    </p>
  );
}

/**
 * The output folder (contract § 9.9): every finished clip and highlights video is also copied
 * there. A path field with Save and Clear, the server's reason when a folder can't be used, and
 * the last copy as a quiet status line. The in-browser mock can't copy files, so it's off there.
 */
export function OutputFolder({
  initial,
  mock,
  sample = false,
}: {
  initial: AppSettings;
  /** Browser mock mode: show the field, but off. */
  mock: boolean;
  /** Sample mode (#347): show the download message and link instead of the local-backend note. */
  sample?: boolean;
}) {
  const inputId = useId();
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState(initial.output_folder ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function save(folder: string | null) {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await getApiClient().updateSettings({
        output_folder: folder,
      });
      setSettings(saved);
      setDraft(saved.output_folder ?? "");
      setNotice(
        saved.output_folder
          ? "Saved. New clips and highlights videos will be copied there."
          : "Cleared. Finished files stay in the app only.",
      );
    } catch (reason) {
      setError(requestErrorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  const disabled = mock || sample;
  const off = disabled || saving;
  return (
    <section
      aria-labelledby={`${inputId}-label`}
      className="flex flex-col gap-3"
    >
      <div className="flex min-h-6 items-center gap-1">
        <h2 id={`${inputId}-label`} className="text-title font-semibold">
          <label htmlFor={inputId} className="text-ink-primary">
            Output folder
          </label>
        </h2>
        <InfoTip label="About the output folder">
          Every clip and highlights video that finishes rendering is also copied
          here, under its download name. Files already in the folder are never
          replaced. Use a full path on this computer, such as
          C:\Users\you\Videos or ~/Videos; a folder that doesn&apos;t exist yet
          is created.
        </InfoTip>
      </div>
      <form
        // On the page, not in a card: the field at a readable width, its buttons beside it.
        className="flex max-w-3xl flex-col gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!off) void save(draft.trim() || null);
        }}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            id={inputId}
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="e.g. ~/Videos/AutoClipper"
            spellCheck={false}
            autoComplete="off"
            disabled={disabled}
            className="tabular-nums"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${inputId}-status${error ? ` ${inputId}-error` : ""}`}
          />
          <div className="flex shrink-0 gap-2 max-sm:justify-end">
            <Button
              variant="ghost"
              disabled={off || !settings.output_folder}
              onClick={() => void save(null)}
            >
              Clear
            </Button>
            <Button type="submit" variant="secondary" disabled={off}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
        {error && (
          <FieldMessage id={`${inputId}-error`} role="alert" tone="error">
            {error}
          </FieldMessage>
        )}
        <div
          id={`${inputId}-status`}
          role="status"
          className="flex min-w-0 flex-col gap-1.5 text-sm text-ink-secondary empty:hidden"
        >
          {sample ? (
            <div className="flex flex-col items-start gap-2">
              <p>{SAMPLE_NOTES.settings.body}</p>
              <a
                href={DOWNLOAD_URL}
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                <DownloadIcon className="size-4" />
                Download AutoClipper
              </a>
            </div>
          ) : (
            mock && <p>{MOCK_MESSAGE}</p>
          )}
          {notice && <p>{notice}</p>}
          {settings.last_copy && <LastCopy copy={settings.last_copy} />}
        </div>
      </form>
    </section>
  );
}
