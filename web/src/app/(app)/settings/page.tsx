import type { Metadata } from "next";

import { SettingsView } from "@/components/settings-view";

export const metadata: Metadata = {
  title: "Settings",
  description:
    "Edit the profiles the start page offers as presets, and choose a folder where finished clips and highlights videos are saved.",
};

export default function SettingsPage() {
  return (
    // The column every page uses; the form keeps its narrower width, left-aligned in it.
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-4 sm:px-8">
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col pt-4 pb-12 focus:outline-none sm:pt-6"
      >
        <SettingsView />
      </main>
    </div>
  );
}
