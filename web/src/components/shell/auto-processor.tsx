"use client";

import { useEffect, useRef } from "react";

import {
  AUTO_FIRST_CHECK_MS,
  AUTO_TICK_MS,
  runAutoCheckIfDue,
  type AutoQueued,
} from "@/components/channels/auto-process";
import { useToast } from "@/components/ui/toast";
import { getApiClient } from "@/lib/api/client";
import { isSampleMode } from "@/lib/api/mode";

/** "Queued 2 new VODs from user_001." */
export function autoQueuedMessage(queued: readonly AutoQueued[]): string {
  const total = queued.reduce((sum, entry) => sum + entry.count, 0);
  const vods = `${total} new ${total === 1 ? "VOD" : "VODs"}`;
  if (queued.length === 1) {
    return `Queued ${vods} from ${queued[0].channel.display_name}.`;
  }
  return `Queued ${vods} from ${queued.length} channels.`;
}

/**
 * The background checker of "auto-process new VODs" (#310): mounted once in each shell, it
 * renders nothing. While the app is open in a tab it checks shortly after the app opens and
 * then whenever the shared schedule says a check is due (every few minutes across all tabs),
 * and says in a toast when it queued something. It holds no state the page reads, so it never
 * re-renders the page; a check that's running when the shell goes away queues nothing more, and
 * still says what it had queued.
 */
export function AutoProcessor() {
  const { show } = useToast();
  const showRef = useRef(show);
  useEffect(() => {
    showRef.current = show;
  }, [show]);

  useEffect(() => {
    // Sample mode (#347) has no server to queue on and no channels to check.
    if (isSampleMode()) return;
    let alive = true;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function tick() {
      if (!alive || running) return;
      running = true;
      try {
        const queued = await runAutoCheckIfDue({
          client: getApiClient(),
          isAlive: () => alive,
        });
        // Said even when the shell went away meanwhile (an app page gave way to a focus
        // page): the toasts live in the root layout, and these VODs were queued.
        if (queued && queued.length > 0) {
          showRef.current(autoQueuedMessage(queued));
        }
      } catch {
        // A check that fails tries again on the next tick.
      } finally {
        running = false;
      }
      if (alive) timer = setTimeout(() => void tick(), AUTO_TICK_MS);
    }

    timer = setTimeout(() => void tick(), AUTO_FIRST_CHECK_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  return null;
}
