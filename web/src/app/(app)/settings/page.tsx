import type { Metadata } from "next";

import { SettingsView } from "@/components/settings-view";

export const metadata: Metadata = {
  title: "Settings",
  description:
    "Choose a folder where finished clips and highlights videos are saved.",
};

export default function SettingsPage() {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col gap-8 pt-4 pb-10 focus:outline-none sm:gap-10 sm:pt-6"
      >
        <SettingsView />
      </main>
    </div>
  );
}
