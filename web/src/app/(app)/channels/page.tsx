import type { Metadata } from "next";
import { Suspense } from "react";

import { ChannelsView } from "@/components/channels/channels-view";
import { SampleUnavailable } from "@/components/sample/sample-unavailable";
import { MainContent } from "@/components/shell/main-content";
import { ButtonLink } from "@/components/ui/button";
import { isSampleMode } from "@/lib/api/mode";

export const metadata: Metadata = {
  title: "Channels",
  description:
    "Track Twitch and YouTube channels, open or process their past streams and videos in one click, or have a Twitch channel's new broadcasts processed automatically.",
};

export default function ChannelsPage() {
  return (
    // The whole width: the grids add columns as the window grows.
    <div className="flex w-full flex-1 flex-col px-4 sm:px-8 xl:px-10">
      <MainContent className="flex min-w-0 flex-1 flex-col pt-4 pb-10 sm:pt-5">
        {/* Sample mode (#347): tracking channels needs the app. */}
        {isSampleMode() ? (
          <SampleUnavailable
            action="channels"
            secondaryAction={
              <ButtonLink href="/library" variant="secondary">
                Open the Library
              </ButtonLink>
            }
          />
        ) : (
          <Suspense>
            <ChannelsView />
          </Suspense>
        )}
      </MainContent>
    </div>
  );
}
