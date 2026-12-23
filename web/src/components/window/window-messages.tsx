"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { useToast } from "@/components/ui/toast";
import {
  showInFinder,
  WINDOW_MESSAGE_EVENT,
  type WindowMessage,
} from "@/lib/app-window";

/**
 * Does what AutoClipper's Mac window asks of the page: open the page of a menu item (Settings,
 * Help), and say that a download is in its folder. Renders nothing; in the root layout, so that
 * every page has it.
 */
export function WindowMessages() {
  const router = useRouter();
  const toast = useToast();

  useEffect(() => {
    const hear = (event: Event) => {
      const message = (event as CustomEvent<WindowMessage>).detail;
      if (message.type === "open") {
        // The welcome fills the window and has its own way out.
        if (!document.querySelector('[data-testid="onboarding"]')) {
          router.push(message.path);
        }
      } else if (message.type === "saved") {
        toast.show(`Saved ${message.name} to ${message.folder}.`, {
          tone: "done",
          action: {
            label: "Show in Finder",
            onClick: () => showInFinder(message.id),
          },
        });
      }
    };
    window.addEventListener(WINDOW_MESSAGE_EVENT, hear);
    return () => window.removeEventListener(WINDOW_MESSAGE_EVENT, hear);
  }, [router, toast]);

  return null;
}
