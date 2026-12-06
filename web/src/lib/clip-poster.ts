// Poster frames for finished videos: the results screen's clip cards (#217) and the highlights
// player (`usePosterFrame`). A `<video preload="metadata">`
// shows black until the browser decodes a frame, and over HTTP/1.1 a browser opens only about
// six connections per host: ten preloading videos can starve each other (and the export polls),
// leaving the last cards black. Instead each card's video stays `preload="none"` with a poster
// grabbed here: one short-lived hidden video per clip, a few at a time, that seeks to a frame
// inside the clip, draws it to a canvas and lets go of its connection. A clip that opens on a
// dark scene (a cutscene, a fade) gets a frame from a little later instead: the first of a few
// tries that isn't mostly dark.

/** Where in a clip the poster comes from: a little way in, past any black first frame. */
export function posterTime(durationS: number): number {
  if (!Number.isFinite(durationS) || durationS <= 0) return 0;
  return Math.min(1.5, durationS * 0.3);
}

/** Later tries for a poster, in seconds after the first one, while the frames are dark. */
const LATER_TRIES_S = [1.5, 3, 4.5, 6.5, 8.5, 10.5];
/** Tries stay inside this share of the clip, so a poster never comes from its end. */
const TRY_WITHIN = 0.4;

/**
 * The times a poster is tried at, in order: `firstS` (`posterTime`, or a moment inside a preview
 * video), then a few later ones inside the clip's first part. `durationS` is the file's length.
 */
export function posterTries(durationS: number, firstS: number): number[] {
  if (!Number.isFinite(durationS) || durationS <= 0) return [0];
  const last = Math.max(0, durationS - 0.1);
  const first = Math.min(Math.max(0, firstS), last);
  const limit = Math.min(last, first + durationS * TRY_WITHIN);
  return [
    first,
    ...LATER_TRIES_S.map((s) => first + s).filter((t) => t <= limit),
  ];
}

/** A pixel this dark (luma, 0–255) counts as black. */
const DARK_LUMA = 32;
/** A frame with more than this share of black pixels is too dark for a poster. */
export const DARK_FRAME_SHARE = 0.5;

/** The share of pixels in RGBA `data` (a canvas's `getImageData`) that are near black. */
export function darkShare(data: ArrayLike<number>): number {
  let dark = 0;
  let total = 0;
  // Every fourth pixel is plenty for a share.
  for (let i = 0; i + 2 < data.length; i += 16) {
    const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (luma < DARK_LUMA) dark += 1;
    total += 1;
  }
  return total === 0 ? 0 : dark / total;
}

/**
 * Which try to keep: the first that isn't mostly dark, else the least dark (the earliest of
 * equals, so a clip with black bars keeps its first try). `shares` are the tries' dark shares,
 * in order; returns an index, or `null` while a later try might still do better.
 */
export function pickPoster(
  shares: readonly number[],
  tries: number,
): number | null {
  const light = shares.findIndex((share) => share <= DARK_FRAME_SHARE);
  if (light !== -1) return light;
  if (shares.length < tries) return null;
  let best = 0;
  shares.forEach((share, i) => {
    if (share < shares[best]) best = i;
  });
  return best;
}

/** Runs async tasks with at most `limit` at once, in the order they were queued. */
export function createLimiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  function next() {
    if (active >= limit) return;
    const start = waiting.shift();
    if (!start) return;
    active += 1;
    start();
  }
  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            next();
          });
      });
      next();
    });
  };
}

const POSTER_WIDTH = 360;
const CAPTURE_TIMEOUT_MS = 15_000;

const limit = createLimiter(2);
const posters = new Map<string, Promise<string>>();

/**
 * Grab one frame of `url` as a JPEG data URL, at `atS` seconds into the file or a little way in.
 * Rejects on any load, CORS or decode problem.
 */
function capture(
  url: string,
  maxWidth: number,
  atS: number | null,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    let settled = false;
    const finish = (error: Error | null, poster?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Drop the source so the browser closes the connection right away.
      video.removeAttribute("src");
      video.load();
      if (error) reject(error);
      else resolve(poster as string);
    };
    const timer = setTimeout(
      () => finish(new Error("poster timed out")),
      CAPTURE_TIMEOUT_MS,
    );
    video.addEventListener("error", () => finish(new Error("poster load")));
    let tries: number[] = [];
    const frames: string[] = [];
    const shares: number[] = [];
    video.addEventListener("loadedmetadata", () => {
      tries = posterTries(
        video.duration,
        atS !== null && Number.isFinite(atS) ? atS : posterTime(video.duration),
      );
      video.currentTime = tries[0];
    });
    video.addEventListener("seeked", () => {
      try {
        const width = Math.min(maxWidth, video.videoWidth || maxWidth);
        const height = Math.round(
          (width * (video.videoHeight || 16)) / (video.videoWidth || 9),
        );
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("no canvas");
        context.drawImage(video, 0, 0, width, height);
        frames.push(canvas.toDataURL("image/jpeg", 0.82));
        shares.push(darkShare(context.getImageData(0, 0, width, height).data));
        const picked = pickPoster(shares, tries.length);
        if (picked !== null) finish(null, frames[picked]);
        else video.currentTime = tries[shares.length];
      } catch (error) {
        finish(error instanceof Error ? error : new Error("poster draw"));
      }
    });
    video.src = url;
  });
}

/**
 * The poster for a finished video, captured once per URL (and width and time) and shared by
 * every view showing it. `width` caps the frame's width in pixels (default 360, enough for a
 * clip card); `atS` is where in the file to grab it (a moment inside a preview video), else a
 * little way in.
 */
export function clipPoster(
  url: string,
  {
    width = POSTER_WIDTH,
    atS = null,
  }: { width?: number; atS?: number | null } = {},
): Promise<string> {
  const key = `${width} ${atS ?? ""} ${url}`;
  let poster = posters.get(key);
  if (!poster) {
    poster = limit(() => capture(url, width, atS));
    // A failure isn't cached: the next mount may try again.
    poster.catch(() => posters.delete(key));
    posters.set(key, poster);
  }
  return poster;
}
