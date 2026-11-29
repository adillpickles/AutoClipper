import type { Metadata } from "next";

import { AppShell } from "@/components/shell/app-shell";
import { ButtonLink } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

export const metadata: Metadata = {
  title: "Page not found",
};

/** Unknown URLs: the app shell, so the sidebar still gets people somewhere useful. */
export default function NotFound() {
  return (
    <AppShell>
      <main
        id="main-content"
        tabIndex={-1}
        className="flex flex-1 flex-col items-center justify-center px-4 pb-16 focus:outline-none"
      >
        <EmptyState
          heading="h1"
          title="Page not found"
          description="There's nothing at this address. It may have moved, or the link is incomplete."
          action={<ButtonLink href="/">Analyze a VOD</ButtonLink>}
          secondaryAction={
            <ButtonLink href="/library" variant="secondary">
              Open the library
            </ButtonLink>
          }
        />
      </main>
    </AppShell>
  );
}
