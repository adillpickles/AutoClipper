import type { Metadata } from "next";

import { LibraryView } from "@/components/library-view";

export const metadata: Metadata = {
  title: "Library",
  description:
    "Browse past and running Twitch VOD analyses, reopen results, and manage saved jobs.",
};

export default function LibraryPage() {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col gap-8 pt-4 pb-10 focus:outline-none sm:gap-10 sm:pt-6"
      >
        <LibraryView />
      </main>
    </div>
  );
}
