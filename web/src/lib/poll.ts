// Status polling that eases off in a background tab (#241). While the page is hidden a poll waits
// at least `HIDDEN_POLL_INTERVAL_MS`, and it runs at once when the page is shown again, so a user
// coming back sees fresh status without the app polling a tab nobody is looking at every 2 s.
// A network-error backoff is different (#254): showing the tab doesn't cut it short, it only
// drops the hidden-tab floor so the retry runs when the backoff itself is over.

/** The slowest a hidden tab polls (api-contract § 9.1). */
export const HIDDEN_POLL_INTERVAL_MS = 10_000;

/** The body of every "Couldn't load …" state when the server doesn't answer at all. */
export const SERVER_DOWN_MESSAGE =
  "Can't reach the server. Check that AutoClipper is running, then try again.";

/** Retries after a network error: 2, 4 and 8 s, then every 10 s (api-contract § 9.1). */
export const FIRST_BACKOFF_MS = 2000;
export const MAX_BACKOFF_MS = 10_000;

export interface PollOptions {
  /** This wait is a backoff after a network error: showing the tab must not end it early. */
  backoff?: boolean;
}

function pageHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

/**
 * Run `callback` after `delayMs` (or `HIDDEN_POLL_INTERVAL_MS` if longer while the page is
 * hidden). A hidden page that becomes visible runs a normal poll right away, and a backoff
 * (`options.backoff`) once `delayMs` has passed since it was scheduled. Returns a cancel function.
 */
export function schedulePoll(
  callback: () => void,
  delayMs: number,
  options: PollOptions = {},
): () => void {
  let done = false;
  const hidden = pageHidden();
  const startedAt = Date.now();
  let timer = setTimeout(
    fire,
    hidden ? Math.max(delayMs, HIDDEN_POLL_INTERVAL_MS) : delayMs,
  );
  function onVisibilityChange() {
    if (pageHidden()) return;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (!options.backoff) {
      fire();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(fire, Math.max(0, startedAt + delayMs - Date.now()));
  }
  function stop() {
    done = true;
    clearTimeout(timer);
    if (hidden)
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }
  function fire() {
    if (done) return;
    stop();
    callback();
  }
  if (hidden) document.addEventListener("visibilitychange", onVisibilityChange);
  return stop;
}

/** `schedulePoll` as a promise; `track` receives the cancel function (the promise then never settles). */
export function waitForPoll(
  delayMs: number,
  track: (cancel: () => void) => void,
  options: PollOptions = {},
): Promise<void> {
  return new Promise<void>((resolve) =>
    track(schedulePoll(resolve, delayMs, options)),
  );
}

export interface PollWaiter {
  /** `waitForPoll`, with the cancel function kept until the wait is over. */
  wait(delayMs: number, options?: PollOptions): Promise<void>;
  /** Cancel every pending wait; their promises never settle, so a poll loop just stops. */
  cancelAll(): void;
}

/** Keeps the cancel functions of a poll loop's waits, so unmounting can stop the loop at once. */
export function createPollWaiter(): PollWaiter {
  const pending = new Set<() => void>();
  return {
    wait(delayMs, options) {
      let cancel: () => void = () => undefined;
      return waitForPoll(
        delayMs,
        (stop) => {
          cancel = stop;
          pending.add(stop);
        },
        options,
      ).then(() => {
        pending.delete(cancel);
      });
    },
    cancelAll() {
      pending.forEach((cancel) => cancel());
      pending.clear();
    },
  };
}
