"use client";

import { useEffect, useState } from "react";

import { HelpSection } from "@/components/settings/help-section";
import { OutputFolder } from "@/components/settings/output-folder";
import {
  takeUnsavedProfiles,
  type UnsavedProfiles,
} from "@/components/settings/profile-autosave";
import { ProfilesSection } from "@/components/settings/profiles-section";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ApiRequestError,
  getApiClient,
  isMockMode,
  requestErrorMessage,
} from "@/lib/api/client";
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
        <Skeleton className="h-6 w-28" />
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[18rem_minmax(0,1fr)] lg:gap-10">
          <div className="flex flex-col gap-4 py-2">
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
          <div className="flex flex-col gap-5 max-lg:hidden">
            <Skeleton className="h-6 w-36" />
            <Skeleton className="h-8 max-w-md" />
            <div className="flex gap-3">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="aspect-[9/16] w-36" />
              ))}
            </div>
            <Skeleton className="h-8 max-w-md" />
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-6 w-36" />
        <Skeleton className="h-9 max-w-3xl" />
      </div>
    </div>
  );
}

/**
 * The settings page: the profiles (saved job options, the start page's presets), the output
 * folder and Help. A server older than 1.2 has no profiles, so only the folder shows. Help
 * needs no server, so it shows whatever the load did.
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
          setLoad({ kind: "error", message: requestErrorMessage(reason) });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  return (
    // The whole column: the profile list beside its editor, then the output folder under a
    // hairline. A failure is centred in the column, like every page's.
    <div className="flex w-full flex-col gap-10">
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
          <div
            className={
              load.profiles ? "border-t border-border-subtle pt-8" : undefined
            }
          >
            <OutputFolder initial={load.settings} mock={isMockMode()} />
          </div>
        </>
      )}

      {load.kind !== "loading" && (
        <div className="border-t border-border-subtle pt-8">
          <HelpSection />
        </div>
      )}
    </div>
  );
}
