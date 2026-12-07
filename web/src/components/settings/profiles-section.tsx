"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { profileIcon } from "@/components/start/preset-row";
import { Button, FOCUS_RING } from "@/components/ui/button";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import {
  AlertCircleIcon,
  CheckIcon,
  MoreIcon,
  PlusIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { inputClasses } from "@/components/ui/input";
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/progress";
import {
  MAX_PROFILES,
  type Profile,
  type ProfileSettings,
} from "@/lib/api/types";
import {
  pickProfile,
  profileSummary,
  type ServerCapabilities,
} from "@/lib/profiles";
import { useMediaQuery } from "@/lib/use-media-query";

import {
  DefaultChip,
  ProfileEditor,
  type ProfileChange,
} from "./profile-editor";
import {
  ProfileAutosaver,
  type SaveStatus,
  type UnsavedProfiles,
} from "./profile-autosave";
import {
  addProfile,
  canAddProfile,
  deleteProfile,
  duplicateProfile,
  makeDefault,
  nextDefaultAfterDelete,
  PROFILE_NAME_MAX,
  renameProfile,
  updateProfile,
} from "./profile-edits";

/** Beside the list from here up (Tailwind's `lg`); below the selected row under it. */
const WIDE_QUERY = "(min-width: 1024px)";

/** How long the "Saved" tick stays. */
const SAVED_TICK_MS = 2000;

/** Why "+ New profile" and Duplicate are off. */
const LIMIT_NOTE = `You can have up to ${MAX_PROFILES} profiles.`;

/** "Saving…", a "Saved" tick that fades, or nothing. A failure shows `SaveFailure` instead. */
function SaveIndicator({ status }: { status: SaveStatus }) {
  const [hiddenAt, setHiddenAt] = useState<number | null>(null);
  const savedAt = status.kind === "saved" ? status.at : null;
  useEffect(() => {
    if (savedAt === null) return;
    const timer = setTimeout(() => setHiddenAt(savedAt), SAVED_TICK_MS);
    return () => clearTimeout(timer);
  }, [savedAt]);
  const showSaved = savedAt !== null && hiddenAt !== savedAt;
  return (
    <p
      role="status"
      className="flex h-5 items-center gap-1.5 text-sm text-ink-tertiary"
    >
      {status.kind === "saving" && (
        <>
          <Spinner className="size-3" />
          Saving…
        </>
      )}
      {savedAt !== null && (
        <span
          className={`inline-flex items-center gap-1 transition-opacity duration-300 ${
            showSaved ? "opacity-100" : "opacity-0"
          }`}
        >
          <CheckIcon className="size-3.5" strokeWidth={2.25} />
          {showSaved && "Saved"}
        </span>
      )}
    </p>
  );
}

/**
 * A failed save, in the header where the "Saved" tick goes so the list doesn't move: the
 * server's reason and Try again. At most two lines, which the header keeps room for on a phone.
 */
function SaveFailure({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex min-w-0 items-center justify-end gap-2 text-sm text-ink-secondary"
    >
      <p
        title={`Changes not saved. ${message}`}
        className="line-clamp-2 min-w-0 text-right"
      >
        <AlertCircleIcon className="mr-1 inline size-3.5 -translate-y-px align-middle text-status-failed" />
        <span className="font-medium text-status-failed">
          Changes not saved.
        </span>{" "}
        {message}
      </p>
      <Button
        variant="secondary"
        size="sm"
        onClick={onRetry}
        className="-my-1.5 shrink-0"
      >
        Try again
      </Button>
    </div>
  );
}

/** The name field that replaces a row while it's renamed: Enter or leaving it keeps the name. */
function RenameField({
  profile,
  onDone,
}: {
  profile: Profile;
  /** The typed name, or null when cancelled with Escape. */
  onDone: (name: string | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const done = useRef(false);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  function finish(name: string | null) {
    if (done.current) return;
    done.current = true;
    onDone(name);
  }
  return (
    <div className="flex items-center gap-3 py-2.5 pr-2.5 pl-2.5">
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-control bg-primary text-primary-ink"
      >
        {profileIcon(profile)}
      </span>
      <input
        ref={inputRef}
        type="text"
        aria-label="Profile name"
        defaultValue={profile.name}
        maxLength={PROFILE_NAME_MAX}
        spellCheck={false}
        autoComplete="off"
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(event.currentTarget.value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(null);
          }
        }}
        onBlur={(event) => finish(event.currentTarget.value)}
        className={inputClasses({ size: "sm" })}
      />
    </div>
  );
}

function ProfileRow({
  profile,
  summary,
  isDefault,
  selected,
  renaming,
  canAdd,
  buttonRef,
  onSelect,
  onRename,
  onRenameDone,
  onDuplicate,
  onMakeDefault,
  onDelete,
  children,
}: {
  profile: Profile;
  summary: string;
  isDefault: boolean;
  selected: boolean;
  renaming: boolean;
  canAdd: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  onSelect: () => void;
  onRename: () => void;
  onRenameDone: (name: string | null) => void;
  onDuplicate: () => void;
  onMakeDefault: () => void;
  onDelete: () => void;
  /** The editor, when it opens under this row (below the list breakpoint). */
  children?: ReactNode;
}) {
  // With the editor inside (a phone), the row stays flat and the editor sits between dividers.
  const look = children
    ? ""
    : selected
      ? "bg-surface-control"
      : "hover:bg-surface-control/60";
  return (
    <li
      data-testid="profile-row"
      className={`relative rounded-card transition-colors duration-150 ${look}`}
    >
      {renaming ? (
        <RenameField profile={profile} onDone={onRenameDone} />
      ) : (
        <>
          <button
            ref={buttonRef}
            type="button"
            aria-pressed={selected}
            onClick={onSelect}
            // Clear of the 48px sticky top bar when it's scrolled to on a phone.
            className={`flex w-full min-w-0 scroll-mt-14 items-center gap-3 rounded-card py-2.5 pr-2.5 pl-2.5 text-left ${FOCUS_RING}`}
          >
            <span
              aria-hidden="true"
              className={`flex size-8 shrink-0 items-center justify-center rounded-control transition-colors ${
                selected
                  ? "bg-primary text-primary-ink"
                  : "bg-surface-elevated text-ink-secondary"
              }`}
            >
              {profileIcon(profile)}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-2 pr-8">
                <span className="truncate text-sm font-medium text-ink-primary">
                  {profile.name}
                </span>
                {isDefault && <DefaultChip />}
              </span>
              {/* Wraps instead of cutting the options off (two lines at most widths). */}
              <span className="text-sm text-pretty text-ink-secondary">
                {summary}
              </span>
            </span>
          </button>
          {/* Beside the name line; the summary runs on under it. */}
          <div className="absolute top-1.5 right-1.5">
            <Menu
              label={`${profile.name} actions`}
              trigger={(props) => (
                <IconButton
                  {...props}
                  size="sm"
                  label={`More actions for ${profile.name}`}
                  tooltip={false}
                >
                  <MoreIcon />
                </IconButton>
              )}
            >
              <MenuItem onSelect={onRename}>Rename</MenuItem>
              <MenuItem disabled={!canAdd} onSelect={onDuplicate}>
                Duplicate
              </MenuItem>
              {!canAdd && <MenuLabel>{LIMIT_NOTE}</MenuLabel>}
              {!isDefault && (
                <MenuItem onSelect={onMakeDefault}>Make default</MenuItem>
              )}
              <MenuSeparator />
              <MenuItem
                tone="danger"
                disabled={profile.builtin}
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
              {profile.builtin && (
                <MenuLabel>Built-in profiles can&apos;t be deleted.</MenuLabel>
              )}
            </Menu>
          </div>
        </>
      )}
      {children}
    </li>
  );
}

function DeleteDialog({
  profile,
  nextDefault,
  onCancel,
  onConfirm,
}: {
  profile: Profile;
  nextDefault: Profile | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Dialog
      labelledBy={titleId}
      describedBy={nextDefault ? descriptionId : undefined}
      onClose={onCancel}
      initialFocus={cancelRef}
    >
      <DialogHeader
        titleId={titleId}
        title={`Delete “${profile.name}”?`}
        description={
          nextDefault ? `${nextDefault.name} becomes the default.` : undefined
        }
        descriptionId={descriptionId}
        onClose={onCancel}
      />
      <div className="flex justify-end gap-2 px-5 pt-2 pb-5 sm:px-6">
        <Button ref={cancelRef} variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="danger" onClick={onConfirm}>
          Delete
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * The profiles (contract § 9.10): a list with the default marked and a ⋯ menu per profile, and
 * an editor for the selected one, beside the list on a wide screen and under its row otherwise.
 * Every change shows at once and is saved on its own (`ProfileAutosaver`).
 */
export function ProfilesSection({
  initial,
  unsaved = null,
  capabilities,
  sample = false,
}: {
  /** The profiles as the server has them. */
  initial: ProfileSettings;
  /** Edits the last visit couldn't save: they show, unsaved, with the failure and Try again. */
  unsaved?: UnsavedProfiles | null;
  capabilities: ServerCapabilities;
  /** Sample mode (#347): label presets as saved in this browser only. */
  sample?: boolean;
}) {
  const headingId = useId();
  const limitNoteId = useId();
  const [settings, setSettings] = useState(unsaved?.settings ?? initial);
  const [status, setStatus] = useState<SaveStatus>(() =>
    unsaved ? { kind: "failed", message: unsaved.message } : { kind: "idle" },
  );
  const [saver] = useState(() => {
    const autosaver = new ProfileAutosaver(initial, {
      settings: setSettings,
      status: setStatus,
    });
    if (unsaved) autosaver.restore(unsaved.settings);
    return autosaver;
  });
  const [selectedId, setSelectedId] = useState(
    () => pickProfile(unsaved?.settings ?? initial, null).profile_id,
  );
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const wide = useMediaQuery(WIDE_QUERY, true);

  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  // A row to focus (after a rename or delete) or scroll to (a phone), once it has rendered.
  const focusRow = useRef<string | null>(null);
  const scrollRow = useRef<string | null>(null);
  useEffect(() => {
    const focusId = focusRow.current;
    focusRow.current = null;
    if (focusId) rowButtons.current.get(focusId)?.focus();
    const scrollId = scrollRow.current;
    scrollRow.current = null;
    if (scrollId) {
      rowButtons.current.get(scrollId)?.scrollIntoView?.({ block: "nearest" });
    }
  });

  // Save anything waiting when the tab is hidden, the page unloads (`pagehide` comes first, and
  // it's the one Safari sends reliably) or Settings is left. Unload saves use `keepalive`.
  useEffect(() => {
    saver.attach();
    function onVisibility() {
      if (document.visibilityState === "hidden") saver.saveWaiting();
    }
    function onPageHide() {
      saver.saveWaiting();
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      saver.detach();
    };
  }, [saver]);

  const selected = pickProfile(settings, selectedId);
  const canAdd = canAddProfile(settings);
  const deleting =
    settings.profiles.find((p) => p.profile_id === deletingId) ?? null;

  function select(id: string) {
    setSelectedId(id);
    if (!wide) scrollRow.current = id;
  }

  function createProfile() {
    const added = addProfile(saver.current, capabilities);
    if (!added) return;
    saver.edit(() => added.settings, { now: true });
    select(added.profileId);
    setRenamingId(added.profileId);
  }

  function duplicate(id: string) {
    const copy = duplicateProfile(saver.current, id);
    if (!copy) return;
    saver.edit(() => copy.settings, { now: true });
    select(copy.profileId);
    // Focus follows the copy (the menu hands it back to the original's ⋯ first).
    focusRow.current = copy.profileId;
  }

  function finishRename(id: string, name: string | null) {
    setRenamingId(null);
    if (name !== null) {
      saver.edit((s) => renameProfile(s, id, name), { now: true });
    }
    focusRow.current = id;
  }

  function confirmDelete(id: string) {
    const before = saver.current.profiles;
    const index = before.findIndex((p) => p.profile_id === id);
    saver.edit((s) => deleteProfile(s, id), { now: true });
    setDeletingId(null);
    const after = saver.current;
    const next =
      selected.profile_id === id
        ? (before[index - 1] ?? pickProfile(after, null)).profile_id
        : selected.profile_id;
    setSelectedId(next);
    focusRow.current = next;
  }

  function change(id: string, edit: ProfileChange) {
    saver.edit((s) => updateProfile(s, id, edit));
  }

  // `?new=1` (the start page's + beside the presets) opens on a new profile, being named. The
  // parameter goes at once, so a reload or Back doesn't add another.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("new") !== "1") return;
    const timer = setTimeout(() => {
      url.searchParams.delete("new");
      window.history.replaceState(window.history.state, "", url);
      createProfile();
    }, 0);
    return () => clearTimeout(timer);
  });

  const editor = (
    <ProfileEditor
      key={selected.profile_id}
      profile={selected}
      capabilities={capabilities}
      isDefault={selected.profile_id === settings.default_profile_id}
      header={wide}
      onChange={(edit) => change(selected.profile_id, edit)}
    />
  );

  // At the limit the reason shows beside the button (not in a hover tip, so touch sees it too).
  const newProfile = (
    <div className="flex items-center gap-2">
      <button
        type="button"
        aria-disabled={!canAdd || undefined}
        aria-describedby={canAdd ? undefined : limitNoteId}
        onClick={() => {
          if (canAdd) createProfile();
        }}
        className={`flex h-11 min-w-0 flex-1 items-center gap-3 rounded-card px-2.5 text-sm font-medium text-ink-secondary transition-colors hover:bg-surface-control/60 hover:text-ink-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-45 aria-disabled:hover:bg-transparent aria-disabled:hover:text-ink-secondary ${FOCUS_RING}`}
      >
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-control border border-dashed border-border-strong"
        >
          <PlusIcon className="size-4" />
        </span>
        New profile
      </button>
      {!canAdd && (
        <p
          id={limitNoteId}
          className="shrink-0 pr-2.5 text-sm text-ink-tertiary"
        >
          {LIMIT_NOTE}
        </p>
      )}
    </div>
  );

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      {/* On a phone a failed save's two lines fit without moving the list. */}
      <div className="flex min-h-6 items-center justify-between gap-3 max-sm:min-h-10">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <h2
              id={headingId}
              className="text-title font-semibold text-ink-primary"
            >
              Profiles
            </h2>
            <InfoTip label="About profiles">
              Profiles are the presets on the start page and the setup page. The
              default one is picked first. Changes save on their own.
            </InfoTip>
          </div>
          {sample && (
            <span
              data-testid="sample-profiles-note"
              className="rounded-pill bg-surface-control px-2.5 py-0.5 text-2xs font-medium text-ink-secondary"
            >
              Saved in this browser only
            </span>
          )}
        </div>
        {status.kind === "failed" ? (
          <SaveFailure
            message={status.message}
            onRetry={() => void saver.flush()}
          />
        ) : (
          <SaveIndicator status={status} />
        )}
      </div>

      {/* No panels: the list is a rail (kept in view beside a long editor), the editor sits on
          the page beside it. */}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[18rem_minmax(0,1fr)] lg:gap-10">
        <div className="-mx-2.5 flex flex-col gap-1 lg:sticky lg:top-[calc(var(--app-topbar-h,3rem)+1rem)]">
          <ul aria-labelledby={headingId} className="flex flex-col gap-1">
            {settings.profiles.map((profile) => {
              const id = profile.profile_id;
              const isSelected = id === selected.profile_id;
              return (
                <ProfileRow
                  key={id}
                  profile={profile}
                  summary={profileSummary(profile, capabilities)}
                  isDefault={id === settings.default_profile_id}
                  selected={isSelected}
                  renaming={id === renamingId}
                  canAdd={canAdd}
                  buttonRef={(element) => {
                    if (element) rowButtons.current.set(id, element);
                    else rowButtons.current.delete(id);
                  }}
                  onSelect={() => select(id)}
                  onRename={() => {
                    select(id);
                    setRenamingId(id);
                  }}
                  onRenameDone={(name) => finishRename(id, name)}
                  onDuplicate={() => duplicate(id)}
                  onMakeDefault={() =>
                    saver.edit((s) => makeDefault(s, id), { now: true })
                  }
                  onDelete={() => setDeletingId(id)}
                >
                  {!wide && isSelected && (
                    <div className="mt-1 border-y border-border-subtle px-2.5 pt-1 pb-1.5">
                      {editor}
                    </div>
                  )}
                </ProfileRow>
              );
            })}
          </ul>
          {newProfile}
        </div>
        {wide && <div className="min-w-0">{editor}</div>}
      </div>

      {deleting && (
        <DeleteDialog
          profile={deleting}
          nextDefault={nextDefaultAfterDelete(settings, deleting.profile_id)}
          onCancel={() => setDeletingId(null)}
          onConfirm={() => confirmDelete(deleting.profile_id)}
        />
      )}
    </section>
  );
}
