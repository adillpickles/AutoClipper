// The changes Settings makes to the profile list, as pure functions on `ProfileSettings` (contract
// § 9.10): each returns the new list, which is saved whole with `PUT /profiles`.

import {
  MAX_PROFILES,
  type Profile,
  type ProfileSettings,
} from "@/lib/api/types";
import {
  BUILTIN_PROFILES,
  profileForServer,
  type ServerCapabilities,
} from "@/lib/profiles";

/** Longest name the server keeps (trimmed). */
export const PROFILE_NAME_MAX = 40;

export function canAddProfile(settings: ProfileSettings): boolean {
  return settings.profiles.length < MAX_PROFILES;
}

/** A new ID matching `^[A-Za-z0-9_-]{1,64}$` that no profile in the list has. */
export function newProfileId(
  profiles: readonly Profile[],
  random: () => number = Math.random,
): string {
  const taken = new Set(profiles.map((p) => p.profile_id));
  const base = `custom_${Math.floor(random() * 36 ** 8).toString(36)}`;
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}_${n}`;
  return id;
}

/** `base`, or "`base` 2", "`base` 3", … if a profile already has that name (any case). */
export function uniqueProfileName(
  base: string,
  profiles: readonly Profile[],
): string {
  const taken = new Set(profiles.map((p) => p.name.trim().toLowerCase()));
  const fit = (name: string, room: number) =>
    name.slice(0, PROFILE_NAME_MAX - room).trimEnd();
  let name = fit(base.trim(), 0);
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
    const suffix = ` ${n}`;
    name = `${fit(base.trim(), suffix.length)}${suffix}`;
  }
  return name;
}

/**
 * A new profile at the end of the list, with the Clips built-in's options as this server would
 * make them. Null at the limit.
 */
export function addProfile(
  settings: ProfileSettings,
  capabilities: ServerCapabilities,
  random?: () => number,
): { settings: ProfileSettings; profileId: string } | null {
  if (!canAddProfile(settings)) return null;
  const profile = profileForServer(
    {
      ...structuredClone(BUILTIN_PROFILES[0]),
      profile_id: newProfileId(settings.profiles, random),
      name: uniqueProfileName("New profile", settings.profiles),
      builtin: false,
    },
    capabilities,
  );
  return {
    settings: { ...settings, profiles: [...settings.profiles, profile] },
    profileId: profile.profile_id,
  };
}

/** A copy of profile `id` right after it, named "… copy". Null at the limit. */
export function duplicateProfile(
  settings: ProfileSettings,
  id: string,
  random?: () => number,
): { settings: ProfileSettings; profileId: string } | null {
  const index = settings.profiles.findIndex((p) => p.profile_id === id);
  if (index < 0 || !canAddProfile(settings)) return null;
  const source = settings.profiles[index];
  const copy: Profile = {
    ...structuredClone(source),
    profile_id: newProfileId(settings.profiles, random),
    name: uniqueProfileName(`${source.name} copy`, settings.profiles),
    builtin: false,
  };
  const profiles = [...settings.profiles];
  profiles.splice(index + 1, 0, copy);
  return { settings: { ...settings, profiles }, profileId: copy.profile_id };
}

/** Change some of profile `id`'s options. */
export function updateProfile(
  settings: ProfileSettings,
  id: string,
  change: Partial<Omit<Profile, "profile_id" | "builtin">>,
): ProfileSettings {
  return {
    ...settings,
    profiles: settings.profiles.map((p) =>
      p.profile_id === id ? { ...p, ...change } : p,
    ),
  };
}

/** Rename profile `id`; a blank name (once trimmed) leaves the list as it was. */
export function renameProfile(
  settings: ProfileSettings,
  id: string,
  name: string,
): ProfileSettings {
  const trimmed = name.trim().slice(0, PROFILE_NAME_MAX).trim();
  const current = settings.profiles.find((p) => p.profile_id === id);
  if (!trimmed || !current || current.name === trimmed) return settings;
  return updateProfile(settings, id, { name: trimmed });
}

/** The first built-in in list order: the default after the default is deleted. */
function firstBuiltin(profiles: readonly Profile[]): Profile | undefined {
  return profiles.find((p) => p.builtin);
}

/**
 * Delete profile `id`. Built-ins stay (the list is returned unchanged). Deleting the default
 * makes the first built-in the default.
 */
export function deleteProfile(
  settings: ProfileSettings,
  id: string,
): ProfileSettings {
  const target = settings.profiles.find((p) => p.profile_id === id);
  if (!target || target.builtin) return settings;
  const profiles = settings.profiles.filter((p) => p.profile_id !== id);
  const defaultId =
    settings.default_profile_id === id
      ? (firstBuiltin(profiles) ?? profiles[0]).profile_id
      : settings.default_profile_id;
  return { profiles, default_profile_id: defaultId };
}

/** Who becomes the default if the default profile `id` is deleted. */
export function nextDefaultAfterDelete(
  settings: ProfileSettings,
  id: string,
): Profile | null {
  if (settings.default_profile_id !== id) return null;
  return (
    firstBuiltin(settings.profiles.filter((p) => p.profile_id !== id)) ?? null
  );
}

export function makeDefault(
  settings: ProfileSettings,
  id: string,
): ProfileSettings {
  if (
    settings.default_profile_id === id ||
    !settings.profiles.some((p) => p.profile_id === id)
  ) {
    return settings;
  }
  return { ...settings, default_profile_id: id };
}
