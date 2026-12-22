"use client";

// The welcome screen's own steps (#355): the tools, a first streamer, the Twitch keys that some
// streamers need, and the end. `./onboarding` decides which come up and in what order.

import { useEffect } from "react";

import { TrackChannelForm } from "@/components/channels/track-channel-form";
import { useChannelFeed } from "@/components/channels/use-channel-feed";
import {
  TwitchKeysForm,
  TwitchKeysGuide,
} from "@/components/settings/twitch-keys-form";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";
import { Skeleton } from "@/components/ui/skeleton";
import { isYouTubeChannel, parseChannel } from "@/lib/api/channel";
import type { ChannelVod } from "@/lib/api/types";
import { formatBroadcastDate, formatTime, formatTimeAgo } from "@/lib/format";
import { untrackChannel } from "@/lib/tracked-channels";

import { enter, StepButtons, StepFrame } from "./step-frame";
import type {
  AddedStreamer,
  OnboardingStep,
  OnboardingStepContext,
} from "./steps";

// --- Tools --------------------------------------------------------------------------------

function ToolsStep({ next, preflight, titleId }: OnboardingStepContext) {
  const { report, loadFailed, missingTools } = preflight;
  const checkFailed = loadFailed && report === null;
  // A tool someone pointed AutoClipper at themselves: only they can fix that.
  const fixes = (report?.checks ?? []).filter(
    (check) =>
      check.status !== "ok" && check.source === "config" && check.fix !== null,
  );
  const canDownload = !checkFailed && missingTools.length > 0;
  return (
    <StepFrame
      titleId={titleId}
      title="First, a few free tools"
      lead={
        checkFailed
          ? "AutoClipper couldn't check them just now. You can get them later in Settings."
          : "AutoClipper uses them to read streams and cut clips. They download while you carry on."
      }
    >
      {fixes.map((check) => (
        <p
          key={check.name}
          className="max-w-[34rem] text-center text-label text-pretty text-ink-secondary"
        >
          {check.fix}
        </p>
      ))}
      <StepButtons>
        {canDownload ? (
          <>
            <Button
              size="lg"
              onClick={() => {
                void preflight.startDownload();
                next();
              }}
            >
              Get the tools
            </Button>
            <Button variant="ghost" size="sm" onClick={next}>
              Later
            </Button>
          </>
        ) : (
          <Button size="lg" onClick={next}>
            Continue
          </Button>
        )}
      </StepButtons>
    </StepFrame>
  );
}

// --- A first streamer ---------------------------------------------------------------------

/** How many of a streamer's latest streams show: enough to see it's them. */
const STREAMS_SHOWN = 3;

function streamDate(vod: ChannelVod): string | null {
  if (vod.created_at === null) return null;
  return vod.created_at_estimated
    ? formatTimeAgo(vod.created_at)
    : formatBroadcastDate(vod.created_at);
}

function AddStreamer({
  next,
  back,
  titleId,
  setStreamer,
  waitingChannel,
  askForKeys,
  preflight,
}: OnboardingStepContext) {
  const keysWork =
    preflight.report?.checks.some(
      (check) => check.name === "twitch_credentials" && check.status === "ok",
    ) ?? false;
  return (
    <StepFrame
      titleId={titleId}
      title="Who do you want to clip?"
      lead="Add a streamer from Twitch or YouTube."
      back={back}
      focusTitle={false}
    >
      <div className="w-full max-w-[32rem]">
        <TrackChannelForm
          variant="hero"
          submitLabel="Add"
          autoFocus
          initialValue={waitingChannel}
          autoSubmit={waitingChannel !== "" && keysWork}
          onNoCredentials={askForKeys}
          onTracked={(login, data) => setStreamer({ login, data })}
        />
      </div>
      <Button variant="ghost" size="sm" onClick={next}>
        Skip
      </Button>
    </StepFrame>
  );
}

function StreamerAdded({
  streamer,
  next,
  titleId,
  setStreamer,
}: OnboardingStepContext & { streamer: AddedStreamer }) {
  const { login, data: found } = streamer;
  const { loads, seed } = useChannelFeed([login], login);
  useEffect(() => {
    if (found) seed(found);
  }, [found, seed]);
  const load = loads[login];
  const data = load?.status === "loaded" ? load.data : found;
  const streams = data?.vods.slice(0, STREAMS_SHOWN);
  const tiles = enter(2);
  const name = data?.channel.display_name;
  // A YouTube channel lists ordinary videos too, or only those.
  const what = isYouTubeChannel(login) ? "videos" : "streams";

  return (
    <StepFrame
      titleId={titleId}
      title={
        <span className="flex flex-col items-center gap-5 short:gap-3">
          {name ? (
            <Avatar
              src={data.channel.profile_image_url}
              name={name}
              decorative
              size="hero"
              className="tracking-normal short:size-12"
            />
          ) : (
            <Skeleton className="size-[clamp(3rem,13vh,7rem)] rounded-full short:size-12" />
          )}
          {name ?? "Your streamer"}
        </span>
      }
      lead={
        load?.status === "error"
          ? load.error.message
          : streams?.length === 0
            ? `No ${what} to clip yet. New ones will show up in Channels.`
            : `Their latest ${what}, ready when you are.`
      }
    >
      {load?.status !== "error" && streams?.length !== 0 && (
        <ul
          className={`grid w-full max-w-[44rem] grid-cols-3 gap-2 text-left sm:gap-4 short:max-w-[26rem] ${tiles.className}`}
          style={tiles.style}
          data-testid="onboarding-streams"
        >
          {streams
            ? streams.map((vod) => (
                <li key={vod.video_id} className="min-w-0">
                  <MediaTile
                    src={vod.thumbnail_url}
                    title={vod.title}
                    meta={streamDate(vod)}
                    overlays={{
                      bottomRight: (
                        <MediaChip>{formatTime(vod.duration_s)}</MediaChip>
                      ),
                    }}
                  />
                </li>
              ))
            : [0, 1, 2].map((i) => (
                <li key={i}>
                  <Skeleton className="aspect-video w-full rounded-card" />
                </li>
              ))}
        </ul>
      )}
      <StepButtons>
        <Button size="lg" onClick={next}>
          Continue
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            // `found` is only there when it was added on this screen.
            if (found) untrackChannel(login);
            setStreamer(null);
          }}
        >
          Someone else
        </Button>
      </StepButtons>
    </StepFrame>
  );
}

function StreamerStep(context: OnboardingStepContext) {
  const { streamer } = context;
  return streamer ? (
    <StreamerAdded key={streamer.login} {...context} streamer={streamer} />
  ) : (
    <AddStreamer {...context} />
  );
}

// --- Twitch keys --------------------------------------------------------------------------

function TwitchStep({
  next,
  back,
  keysSaved,
  preflight,
  titleId,
  waitingChannel,
}: OnboardingStepContext) {
  const wanted = parseChannel(waitingChannel);
  return (
    <StepFrame
      titleId={titleId}
      title="Connect Twitch"
      lead={
        wanted
          ? `To read ${wanted}'s streams, AutoClipper needs your own free Twitch keys.`
          : "To read Twitch streams, AutoClipper needs your own free keys. You can also add them later in Settings."
      }
      back={back}
    >
      <div className="flex w-full max-w-[44rem] flex-col gap-5 text-left">
        <TwitchKeysGuide />
        <TwitchKeysForm
          centered
          onSaved={(report) => {
            preflight.applyReport(report);
            keysSaved();
          }}
        />
      </div>
      <Button variant="ghost" size="sm" onClick={next}>
        Skip
      </Button>
    </StepFrame>
  );
}

// --- The end ------------------------------------------------------------------------------

function DoneStep({ titleId }: OnboardingStepContext) {
  return <StepFrame titleId={titleId} title="That's it." big />;
}

export const TOOLS_STEP: OnboardingStep = { id: "tools", Component: ToolsStep };
export const STREAMER_STEP: OnboardingStep = {
  id: "streamer",
  Component: StreamerStep,
};
export const TWITCH_STEP: OnboardingStep = {
  id: "twitch",
  Component: TwitchStep,
};
export const DONE_STEP: OnboardingStep = { id: "done", Component: DoneStep };
