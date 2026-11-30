import type { Metadata } from "next";
import { Suspense } from "react";

import { ChannelsView } from "@/components/channels/channels-view";
import { MainContent } from "@/components/shell/main-content";

export const metadata: Metadata = {
  title: "Channels",
  description:
    "Track Twitch channels, see which past broadcasts are new, analyzed or in progress, and queue several at once.",
};

export default function ChannelsPage() {
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <MainContent className="flex min-w-0 flex-1 flex-col pt-4 pb-10 sm:pt-5">
        <Suspense>
          <ChannelsView />
        </Suspense>
      </MainContent>
    </div>
  );
}
