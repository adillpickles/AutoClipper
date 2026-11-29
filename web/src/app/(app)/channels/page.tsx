import type { Metadata } from "next";
import { Suspense } from "react";

import { ChannelsView } from "@/components/channels/channels-view";

export const metadata: Metadata = {
  title: "Channels",
  description:
    "Track Twitch channels, see which past broadcasts are new, analyzed or in progress, and queue several at once.",
};

export default function ChannelsPage() {
  return (
    <div className="flex w-full flex-1 flex-col px-4 sm:px-6 lg:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col pt-4 pb-10 focus:outline-none sm:pt-5"
      >
        <Suspense>
          <ChannelsView />
        </Suspense>
      </main>
    </div>
  );
}
