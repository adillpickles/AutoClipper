"use client";

// Settings → Twitch keys (#355): whether AutoClipper has working Twitch keys, and the form to
// add or change them (the same one as the welcome screen).

import { useEffect, useId, useState } from "react";

import { PREFLIGHT_CHANGED_EVENT } from "@/components/shell/use-preflight-setup";
import { Button } from "@/components/ui/button";
import { CheckCircleIcon } from "@/components/ui/icons";
import { Skeleton } from "@/components/ui/skeleton";
import { getApiClient } from "@/lib/api/client";
import type { PreflightReport } from "@/lib/api/types";

import { TwitchKeysForm, TwitchKeysGuide } from "./twitch-keys-form";

function keysSet(report: PreflightReport): boolean {
  return report.checks.some(
    (check) => check.name === "twitch_credentials" && check.status === "ok",
  );
}

export function TwitchKeysSection() {
  const headingId = useId();
  // null while loading; "unknown" when the checks couldn't load (the form still works).
  const [state, setState] = useState<"set" | "missing" | "unknown" | null>(
    null,
  );
  const [editing, setEditing] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getApiClient()
      .getPreflight()
      .then((report) => {
        if (!cancelled) setState(keysSet(report) ? "set" : "missing");
      })
      .catch(() => {
        if (!cancelled) setState("unknown");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const showForm = state !== null && (state !== "set" || editing);

  return (
    <section
      aria-labelledby={headingId}
      className="flex max-w-3xl flex-col gap-3"
      data-testid="twitch-keys-section"
    >
      <h2 id={headingId} className="text-title font-semibold text-ink-primary">
        Twitch keys
      </h2>
      {state === null && <Skeleton className="h-12 w-full" />}
      {state === "set" && !editing && (
        <div className="flex flex-wrap items-center gap-3 rounded-card bg-surface-control px-4 py-3">
          <CheckCircleIcon className="size-5 shrink-0 text-status-done" />
          <span className="flex-1 text-sm text-ink-primary">
            {justSaved
              ? "Saved. AutoClipper is using your new keys."
              : "Your Twitch keys are set."}
          </span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setEditing(true)}
          >
            Change keys
          </Button>
        </div>
      )}
      {showForm && (
        <>
          <p className="text-sm text-ink-secondary">
            AutoClipper reads Twitch streams with your own free Twitch app keys.
          </p>
          <TwitchKeysGuide />
          <TwitchKeysForm
            onSaved={(report) => {
              const ok = keysSet(report);
              setState(ok ? "set" : "missing");
              setEditing(false);
              setJustSaved(ok);
              // Clear or update the top bar's setup status right away.
              window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
            }}
          />
          {editing && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setEditing(false)}
            >
              Keep the current keys
            </Button>
          )}
        </>
      )}
    </section>
  );
}
