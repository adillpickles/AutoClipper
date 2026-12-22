"use client";

import { useEffect, useState } from "react";

import { AiHelperSection } from "@/components/settings/ai-helper-section";
import { HelpSection } from "@/components/settings/help-section";
import { OutputFolder } from "@/components/settings/output-folder";
import {
  takeUnsavedProfiles,
  type UnsavedProfiles,
} from "@/components/settings/profile-autosave";
import { ProfilesSection } from "@/components/settings/profiles-section";
import { StorageSection } from "@/components/settings/storage-section";
import { TwitchKeysSection } from "@/components/settings/twitch-keys-section";
import { TWITCH_KEYS_SETTINGS_ID } from "@/components/setup/credentials-help";
import {
  SettingsNav,
  type SettingsGroup,
} from "@/components/settings/settings-nav";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ApiRequestError,
  getApiClient,
  isMockMode,
  isSampleMode,
  requestErrorMessage,
} from "@/lib/api/client";
import type {
  AiHelperSettings,
  AppSettings,
  ProfileSettings,
  StorageUsage,
} from "@/lib/api/types";
import { onboardingAvailable } from "@/lib/onboarding";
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
      /** Null on a server without the AI helper (#385), and in the sample. */
      aiHelper: AiHelperSettings | null;
      /**
       * "checking" while a slow disk holds the sizes up, "failed" when they couldn't be read; null
       * without `/storage` and in the sample.
       */
      storage: StorageUsage | "checking" | "failed" | null;
      /** Edits the last visit to Settings couldn't save. */
      unsaved: UnsavedProfiles | null;
      capabilities: ServerCapabilities;
      /** The server runs real analyses, so the welcome screen (#355) can open. */
      welcome: boolean;
    };

/** A server older than 1.2 doesn't have `/profiles`, nor one before #385 `/ai-helper`. */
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

/** How long the page waits for the Storage sizes before it opens without them. */
const STORAGE_HEAD_START_MS = 1000;

const PROFILES: SettingsGroup = { id: "profiles", label: "Profiles" };
const FOLDER: SettingsGroup = { id: "output-folder", label: "Output folder" };
const STORAGE: SettingsGroup = { id: "storage", label: "Storage" };
const TWITCH: SettingsGroup = {
  id: TWITCH_KEYS_SETTINGS_ID,
  label: "Twitch keys",
};
const AI: SettingsGroup = { id: "ai-helper", label: "AI helper" };
const HELP: SettingsGroup = { id: "help", label: "Help" };
const GROUP_IDS = new Set(
  [PROFILES, FOLDER, STORAGE, TWITCH, AI, HELP].map((group) => group.id),
);

/** A group's place on the page: the target of its link, clear of the sticky top bar. */
const GROUP_CLASS = "scroll-mt-16 outline-none";

/**
 * The settings page: the profiles (saved job options, the start page's presets), the output
 * folder and Help, with a column of links to each. A server older than 1.2 has no profiles, so
 * they don't show. The sample (#347) shows only what works there: the profiles (kept in the
 * browser) and Help. Help needs no server, so it shows whatever the load did.
 */
export function SettingsView() {
  const sample = isSampleMode();
  const keys = !sample && !isMockMode();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const client = getApiClient();
    const storageLoad = sample
      ? Promise.resolve(null)
      : client
          .getStorage()
          .catch((error: unknown) =>
            noProfilesEndpoint(error) ? null : ("failed" as const),
          );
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
      sample
        ? Promise.resolve(null)
        : client.getAiHelper().catch((error: unknown) => {
            if (noProfilesEndpoint(error)) return null;
            throw error;
          }),
      // Sizes usually arrive with the rest. A slow disk (an output folder on a network share
      // that's off) holds up only the Storage group.
      Promise.race([
        storageLoad,
        new Promise<"checking">((resolve) =>
          setTimeout(() => resolve("checking"), STORAGE_HEAD_START_MS),
        ),
      ]),
    ])
      .then(([settings, profiles, health, aiHelper, storage]) => {
        if (cancelled) return;
        const capabilities = serverCapabilities(health);
        const unsaved = profiles ? takeUnsavedProfiles() : null;
        setLoad({
          kind: "ready",
          settings,
          profiles: profiles && editableProfiles(profiles, capabilities),
          aiHelper,
          storage,
          unsaved: unsaved && {
            ...unsaved,
            settings: editableProfiles(unsaved.settings, capabilities),
          },
          capabilities,
          welcome: onboardingAvailable(health),
        });
        if (storage !== "checking") return;
        void storageLoad.then((sizes) => {
          if (cancelled) return;
          setLoad((current) =>
            current.kind === "ready" ? { ...current, storage: sizes } : current,
          );
        });
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setLoad({ kind: "error", message: requestErrorMessage(reason) });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, sample]);

  // Deep links like /settings#twitch-keys arrive while the skeleton is still on screen, so
  // scroll and move focus once the sections mount.
  useEffect(() => {
    if (load.kind !== "ready") return;
    const id = window.location.hash.slice(1);
    if (!GROUP_IDS.has(id)) return;
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView?.({ block: "start" });
    target.focus({ preventScroll: true });
  }, [load.kind]);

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
        <div className="flex flex-col gap-6 md:grid md:grid-cols-[12rem_minmax(0,1fr)] md:items-start md:gap-8">
          <SettingsNav
            groups={[
              ...(load.profiles ? [PROFILES] : []),
              // The output folder needs the app on a PC: the sample leaves it out.
              ...(sample ? [] : [FOLDER]),
              // Storage needs the local backend; an older server without it leaves it out.
              ...(load.storage ? [STORAGE] : []),
              // The Twitch keys are saved on a server: not in the browser mock or the sample.
              ...(keys ? [TWITCH] : []),
              ...(load.aiHelper ? [AI] : []),
              HELP,
            ]}
          />
          <div className="flex min-w-0 flex-col gap-10">
            {load.profiles && (
              <div id={PROFILES.id} tabIndex={-1} className={GROUP_CLASS}>
                <ProfilesSection
                  initial={load.profiles}
                  unsaved={load.unsaved}
                  capabilities={load.capabilities}
                  sample={sample}
                />
              </div>
            )}
            {!sample && (
              <div
                id={FOLDER.id}
                tabIndex={-1}
                className={`${GROUP_CLASS} ${load.profiles ? "border-t border-border-subtle pt-8" : ""}`}
              >
                <OutputFolder initial={load.settings} mock={isMockMode()} />
              </div>
            )}
            {load.storage && !sample && (
              <div
                id={STORAGE.id}
                tabIndex={-1}
                className={`${GROUP_CLASS} border-t border-border-subtle pt-8`}
              >
                <StorageSection initial={load.storage} mock={isMockMode()} />
              </div>
            )}
            {keys && (
              <div
                id={TWITCH.id}
                tabIndex={-1}
                className={`${GROUP_CLASS} border-t border-border-subtle pt-8`}
              >
                <TwitchKeysSection />
              </div>
            )}
            {load.aiHelper && (
              <div
                id={AI.id}
                tabIndex={-1}
                className={`${GROUP_CLASS} border-t border-border-subtle pt-8`}
              >
                <AiHelperSection initial={load.aiHelper} mock={isMockMode()} />
              </div>
            )}
            <div
              id={HELP.id}
              tabIndex={-1}
              className={`${GROUP_CLASS} border-t border-border-subtle pt-8`}
            >
              <HelpSection sample={sample} welcome={load.welcome} />
            </div>
          </div>
        </div>
      )}

      {load.kind === "error" && (
        <div className="border-t border-border-subtle pt-8">
          <HelpSection sample={sample} />
        </div>
      )}
    </div>
  );
}
