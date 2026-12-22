"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { CredentialsHelp } from "@/components/setup/credentials-help";
import { Button } from "@/components/ui/button";
import { ChannelsIcon } from "@/components/ui/icons";
import { FieldMessage } from "@/components/ui/input";
import {
  channelInfoKey,
  channelInputMessage,
  parseChannel,
} from "@/lib/api/channel";
import { getApiClient } from "@/lib/api/client";
import type { ChannelVodsResponse } from "@/lib/api/types";
import {
  MAX_TRACKED_CHANNELS,
  readTrackedChannels,
  trackChannel,
} from "@/lib/tracked-channels";

import {
  CHANNEL_VOD_LIMIT,
  channelLoadError,
  type ChannelLoadError,
} from "./use-channel-feed";

const FULL_MESSAGE = `You're tracking ${MAX_TRACKED_CHANNELS} channels, the most this page keeps. Untrack one to add another.`;

/**
 * The "Channel name or link" field and its "Track" button. It checks the text, looks the
 * channel up (`GET /channels/vods`), tracks it and hands the listing back, or shows why not
 * under the field. `hero` is the centered version for a page with no tracked channels and for
 * the welcome screen, which calls it "Add" and asks for missing Twitch keys itself.
 */
export function TrackChannelForm({
  variant,
  initialValue = "",
  autoSubmit = false,
  autoFocus = false,
  submitLabel = "Track",
  onTracked,
  onNoCredentials,
}: {
  variant: "hero" | "popover";
  initialValue?: string;
  /** Look `initialValue` up at once (a `?channel=` link to a channel not tracked yet). */
  autoSubmit?: boolean;
  autoFocus?: boolean;
  submitLabel?: string;
  /**
   * Called with the channel's key and, when it was looked up, its listing. `added` is false when
   * it was tracked before, which only the lookup can say for a YouTube @handle.
   */
  onTracked: (
    login: string,
    data: ChannelVodsResponse | null,
    added: boolean,
  ) => void;
  /** Called with the text instead of showing how to add the missing Twitch keys. */
  onNoCredentials?: (text: string) => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  // The server has no Twitch credentials: the message, plus the way to set them up.
  const [credentials, setCredentials] = useState<ChannelLoadError | null>(null);
  const [pending, setPending] = useState(false);
  const seq = useRef(0);
  const autoSubmitted = useRef(false);

  // A lookup that answers after the field is gone (the page moved on) tracks nothing.
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function submit(text: string) {
    setCredentials(null);
    const invalid = channelInputMessage(text);
    if (invalid !== null) {
      setError(invalid);
      inputRef.current?.focus();
      return;
    }
    const login = parseChannel(text) ?? text.trim().toLowerCase();
    const tracked = readTrackedChannels();
    if (tracked.some((entry) => entry.login === login)) {
      setError(null);
      onTracked(login, null, false);
      return;
    }
    // A YouTube @handle or name may be a channel tracked already: only its lookup says.
    const known = !/[@/]/.test(login);
    if (known && tracked.length >= MAX_TRACKED_CHANNELS) {
      setError(FULL_MESSAGE);
      return;
    }
    const current = ++seq.current;
    setPending(true);
    setError(null);
    try {
      const data = await getApiClient().getChannelVods(
        text.trim(),
        CHANNEL_VOD_LIMIT,
      );
      if (current !== seq.current || !alive.current) return;
      const result = trackChannel(data.channel);
      if (result === "full") {
        setError(FULL_MESSAGE);
        return;
      }
      setValue("");
      onTracked(channelInfoKey(data.channel), data, result === "added");
    } catch (caught) {
      if (current !== seq.current || !alive.current) return;
      const failure = channelLoadError(caught);
      if (failure.kind === "no_credentials" && onNoCredentials) {
        onNoCredentials(text.trim());
        return;
      }
      setError(failure.message);
      setCredentials(failure.kind === "no_credentials" ? failure : null);
      inputRef.current?.focus();
    } finally {
      if (current === seq.current && alive.current) setPending(false);
    }
  }

  useEffect(() => {
    if (!autoSubmit || autoSubmitted.current || !initialValue.trim()) return;
    autoSubmitted.current = true;
    void submit(initialValue);
    // Run once for the link the page opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSubmit, initialValue]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(value);
  }

  const errorId = `${id}-error`;
  const hero = variant === "hero";

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-busy={pending || undefined}
      className={
        hero
          ? "flex w-full flex-col gap-2 text-left"
          : "flex w-72 flex-col gap-2"
      }
    >
      <label
        htmlFor={id}
        className={hero ? "sr-only" : "text-sm font-medium text-ink-secondary"}
      >
        Channel name or link
      </label>
      <div
        className={
          hero
            ? "flex h-14 items-center gap-3 rounded-pill border border-border-strong bg-surface-control pr-2 pl-5 shadow-[0_0_0_6px_transparent] transition-[border-color,background-color,box-shadow] duration-200 focus-within:border-accent focus-within:shadow-[0_0_0_6px_var(--accent-soft)] hover:bg-surface-elevated has-aria-invalid:border-status-failed"
            : "flex items-center gap-2"
        }
      >
        {hero && <ChannelsIcon className="size-5 text-ink-tertiary" />}
        <input
          ref={inputRef}
          id={id}
          name="channel"
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="Name, @handle or link"
          value={value}
          // The welcome screen is one question: its field is where to start.
          autoFocus={autoFocus}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
            setCredentials(null);
          }}
          aria-invalid={error !== null || undefined}
          aria-describedby={error ? errorId : undefined}
          className={
            hero
              ? "h-full min-w-0 flex-1 bg-transparent text-base text-ink-primary outline-none placeholder:text-ink-tertiary"
              : "h-9 min-w-0 flex-1 rounded-control border border-border-strong bg-surface-control px-3 text-sm text-ink-primary transition-colors placeholder:text-ink-tertiary hover:bg-surface-panel focus-visible:border-accent focus-visible:outline-none aria-invalid:border-status-failed"
          }
        />
        <Button
          type="submit"
          variant="primary"
          size={hero ? "lg" : "sm"}
          disabled={pending}
          className={hero ? "shrink-0 px-6" : "shrink-0"}
        >
          {pending ? "Looking up…" : submitLabel}
        </Button>
      </div>
      {error && (
        <FieldMessage
          id={errorId}
          role="alert"
          tone="error"
          className={hero ? "px-5" : ""}
        >
          {error}
        </FieldMessage>
      )}
      {credentials && (
        <div className={hero ? "px-5" : ""}>
          <CredentialsHelp
            missing={credentials.missing}
            size="sm"
            variant="secondary"
          />
        </div>
      )}
    </form>
  );
}
