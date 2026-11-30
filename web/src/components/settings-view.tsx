"use client";

import { useEffect, useState } from "react";

import { OutputFolder } from "@/components/settings/output-folder";
import {
  takeUnsavedProfiles,
  type UnsavedProfiles,
} from "@/components/settings/profile-autosave";
import { ProfilesSection } from "@/components/settings/profiles-section";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiRequestError, getApiClient, isMockMode } from "@/lib/api/client";
import type { AppSettings, ProfileSettings } from "@/lib/api/types";
import {
  DEFAULT_PROFILE_SETTINGS,
  profileForServer,
  profileSavesSettled,
  serverCapabilities,
  type ServerCapabilities,
} from "@/lib/profiles";

type Load =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      settings: AppSettings;
      /** Null on a server older than 1.2, which has no profiles. */
      profiles: ProfileSettings | null;
      /** Edits the last visit to Settings couldn't save. */
      unsaved: UnsavedProfiles | null;
      capabilities: ServerCapabilities;
    };

/** The app's standard words for a server it can't reach. */
const UNREACHABLE =
  "Can't reach the server. Check that AutoClipper is running, then try again.";

function errorMessage(error: unknown): string {
  return error instanceof ApiRequestError ? error.error.message : UNREACHABLE;
}

/** A server older than 1.2 doesn't have `/profiles`. */
function noProfilesEndpoint(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.status === 404 || error.status === 405)
  );
}

/**
 * The profiles as the editor shows them: layouts and caption styles the server no longer lists
 * are replaced, so the next save is one it accepts.
 */
function editableProfiles(
  settings: ProfileSettings,
  capabilities: ServerCapabilities,
): ProfileSettings {
  const source =
    settings.profiles.length > 0 ? settings : DEFAULT_PROFILE_SETTINGS;
  return {
    ...source,
    profiles: source.profiles.map((p) => profileForServer(p, capabilities)),
  };
}

function SettingsSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-10">
      <span className="sr-only">Loading settings…</span>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-5 w-24" />
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
          <div className="flex flex-col gap-2 rounded-large bg-surface-panel p-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3">
                <Skeleton className="size-8 shrink-0" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-28" />
                  <Skeleton className="h-3 w-full" />
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-4 rounded-large bg-surface-panel p-4 max-lg:hidden">
            <Skeleton className="h-5 w-36" />
            {[0, 1].map((i) => (
              <Skeleton key={i} className="h-8" />
            ))}
            <div className="flex gap-3">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="aspect-[9/16] w-12" />
              ))}
            </div>
            <Skeleton className="h-8" />
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-16 rounded-large" />
      </div>
    </div>
  );
}

/**
 * The settings page: the profiles (saved job options, the start page's presets) and the output
 * folder. A server older than 1.2 has no profiles, so only the folder shows.
 */
export function SettingsView() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const client = getApiClient();
    Promise.all([
      client.getSettings(),
      // Coming back right after leaving: the save sent on the way out comes first.
      profileSavesSettled().then(() =>
        client.getProfiles().catch((error: unknown) => {
          if (noProfilesEndpoint(error)) return null;
          throw error;
        }),
      ),
      client.getHealth(),
    ])
      .then(([settings, profiles, health]) => {
        if (cancelled) return;
        const capabilities = serverCapabilities(health);
        const unsaved = profiles ? takeUnsavedProfiles() : null;
        setLoad({
          kind: "ready",
          settings,
          profiles: profiles && editableProfiles(profiles, capabilities),
          unsaved: unsaved && {
            ...unsaved,
            settings: editableProfiles(unsaved.settings, capabilities),
          },
          capabilities,
        });
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setLoad({ kind: "error", message: errorMessage(reason) });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    <div className="flex w-full max-w-5xl flex-col gap-10">
      <h1 className="sr-only">Settings</h1>

      {load.kind === "loading" && <SettingsSkeleton />}

      {load.kind === "error" && (
        <ErrorState
          title="Couldn't load settings"
          message={load.message}
          primaryAction={
            <Button
              size="sm"
              onClick={() => {
                setLoad({ kind: "loading" });
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          }
        />
      )}

      {load.kind === "ready" && (
        <>
          {load.profiles && (
            <ProfilesSection
              initial={load.profiles}
              unsaved={load.unsaved}
              capabilities={load.capabilities}
            />
          )}
          <OutputFolder initial={load.settings} mock={isMockMode()} />
        </>
      )}
    </div>
  );
}
