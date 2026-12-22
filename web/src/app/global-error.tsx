"use client";

import "@fontsource-variable/inter";
import { useLayoutEffect } from "react";

import { Button } from "@/components/ui/button";
import { WindowControls } from "@/components/window/window-controls";
import { restoreAppWindow } from "@/lib/app-window";
import "./globals.css";

/** When even the layout failed. It replaces the whole document, so it brings its own. */
export default function GlobalError() {
  useLayoutEffect(restoreAppWindow, []);
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col bg-surface-canvas font-sans text-ink-primary">
        <title>AutoClipper</title>
        <div
          aria-hidden="true"
          className="window-drag fixed inset-x-0 top-0 h-(--window-top)"
        />
        <WindowControls />
        <main className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <h1 className="text-xl font-semibold">Something went wrong</h1>
          <p className="max-w-sm text-sm text-ink-secondary">
            Your clips are safe. Reload to carry on.
          </p>
          <Button variant="primary" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </main>
      </body>
    </html>
  );
}
