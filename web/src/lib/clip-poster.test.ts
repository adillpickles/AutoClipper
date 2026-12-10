// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clipPoster,
  createLimiter,
  darkShare,
  pickPoster,
  posterTime,
  posterTries,
  registerPosterImage,
} from "@/lib/clip-poster";

describe("posterTime", () => {
  it("picks a frame a little way into the clip", () => {
    expect(posterTime(30)).toBe(1.5);
    expect(posterTime(2)).toBeCloseTo(0.6);
    expect(posterTime(0)).toBe(0);
    expect(posterTime(Number.NaN)).toBe(0);
    expect(posterTime(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("createLimiter", () => {
  it("runs at most `limit` tasks at once, in order, and keeps going after failures", async () => {
    const run = createLimiter(2);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const task =
      (id: number, fail = false) =>
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(id);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        if (fail) throw new Error(`task ${id}`);
        return id;
      };
    const results = await Promise.allSettled([
      run(task(1)),
      run(task(2, true)),
      run(task(3)),
      run(task(4)),
      run(task(5)),
    ]);
    expect(peak).toBe(2);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(results.map((r) => r.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
  });
});

describe("posterTries", () => {
  it("starts at the first time, then tries later ones inside the clip's first part", () => {
    expect(posterTries(45, 1.5)).toEqual([1.5, 3, 4.5, 6, 8, 10, 12]);
    // A 10 s clip: tries stay within its first 4 s after the start.
    expect(posterTries(10, 1.5)).toEqual([1.5, 3, 4.5]);
    // A moment inside a longer preview video starts there.
    expect(posterTries(53, 5.5)).toEqual([5.5, 7, 8.5, 10, 12, 14, 16]);
    expect(posterTries(0, 1.5)).toEqual([0]);
    expect(posterTries(Number.NaN, 1.5)).toEqual([0]);
  });
});

/** RGBA pixels: `dark` of `total` black, the rest mid grey. */
function pixels(dark: number, total = 100): Uint8ClampedArray {
  const data = new Uint8ClampedArray(total * 4 * 4);
  for (let p = 0; p < total * 4; p += 1) {
    const value = Math.floor(p / 4) < dark ? 5 : 140;
    data.set([value, value, value, 255], p * 4);
  }
  return data;
}

describe("darkShare and pickPoster", () => {
  it("measures black pixels and keeps the first frame that isn't mostly dark", () => {
    expect(darkShare(pixels(70))).toBeCloseTo(0.7);
    expect(darkShare(pixels(0))).toBe(0);
    expect(darkShare(new Uint8ClampedArray())).toBe(0);
    // Kai's #1 opens on a dark cutscene: the first tries are dark, a later one isn't.
    expect(pickPoster([0.72, 0.7], 7)).toBeNull();
    expect(pickPoster([0.72, 0.7, 0.37], 7)).toBe(2);
    expect(pickPoster([0.2], 7)).toBe(0);
    // Every try dark (black bars, a night scene): the least dark, the earliest of equals.
    expect(pickPoster([0.7, 0.68, 0.68], 3)).toBe(1);
    expect(pickPoster([0.68, 0.68], 2)).toBe(0);
  });
});

/** A fake hidden video: its frames are dark before `lightFrom` s; `stuckAfter` seeks never end. */
function fakeVideo({
  lightFrom = 0,
  stuckAfter = Number.POSITIVE_INFINITY,
}: { lightFrom?: number; stuckAfter?: number } = {}) {
  const seeks: number[] = [];
  const video = Object.assign(new EventTarget(), {
    crossOrigin: "",
    muted: false,
    playsInline: false,
    preload: "",
    duration: 45,
    videoWidth: 720,
    videoHeight: 1280,
    _time: 0,
    _lightFrom: lightFrom,
    _released: false,
    removeAttribute: () => {
      video._released = true;
    },
    load: () => undefined,
  });
  Object.defineProperty(video, "currentTime", {
    get: () => video._time,
    set: (t: number) => {
      video._time = t;
      seeks.push(t);
      if (seeks.length > stuckAfter) return;
      queueMicrotask(() => video.dispatchEvent(new Event("seeked")));
    },
  });
  Object.defineProperty(video, "src", {
    set: () =>
      queueMicrotask(() => video.dispatchEvent(new Event("loadedmetadata"))),
  });
  return { video, seeks };
}

/** `document.createElement` hands out `videos` in order and canvases that draw them. */
function useFakes(videos: ReturnType<typeof fakeVideo>["video"][]) {
  const queue = [...videos];
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
    if (tag === "video") return queue.shift() as unknown as HTMLElement;
    if (tag !== "canvas") return create(tag);
    let drawn = videos[0];
    return {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (source: typeof drawn) => {
          drawn = source;
        },
        getImageData: () => ({
          data: pixels(drawn._time < drawn._lightFrom ? 72 : 37),
        }),
      }),
      toDataURL: () => `frame@${drawn._time}`,
    } as unknown as HTMLElement;
  });
}

describe("clipPoster", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
  });

  it("takes one seek for a clip that doesn't open dark, as before", async () => {
    const light = fakeVideo();
    useFakes([light.video]);
    expect(await clipPoster("/light.mp4")).toBe("frame@1.5");
    expect(light.seeks).toEqual([1.5]);
    expect(light.video._released).toBe(true);
  });

  it.each([
    {
      url: "http://127.0.0.1:47301/api/v1/media/protected.mp4",
      desktopSession: true,
      crossOrigin: "use-credentials",
    },
    {
      url: "http://127.0.0.1:47302/api/v1/media/other-port.mp4",
      desktopSession: true,
      crossOrigin: "anonymous",
    },
    {
      url: "http://127.0.0.1:47301/api/v1/media/dev.mp4",
      desktopSession: false,
      crossOrigin: "anonymous",
    },
  ])(
    "uses $crossOrigin for $url",
    async ({ url, desktopSession, crossOrigin }) => {
      window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
        apiOrigin: "http://127.0.0.1:47301",
        apiMode: "http",
        desktopSession,
      };
      const { video } = fakeVideo();
      useFakes([video]);
      expect(await clipPoster(url)).toBe("frame@1.5");
      expect(video.crossOrigin).toBe(crossOrigin);
    },
  );

  it("skips a dark opening and keeps a later frame, with no change to the video", async () => {
    // A fake 45 s clip whose frames are dark until 10 s in.
    const dark = fakeVideo({ lightFrom: 10 });
    const later = fakeVideo({ lightFrom: 10 });
    useFakes([dark.video, later.video]);
    expect(await clipPoster("/dark-opening.mp4")).toBe("frame@10");
    // The first try, then the rest on a new video once it's this clip's turn again.
    expect(dark.seeks).toEqual([1.5]);
    expect(later.seeks).toEqual([3, 4.5, 6, 8, 10]);
    expect(dark.video._released).toBe(true);
    expect(later.video._released).toBe(true);
  });

  it("tries a dark opening's later frames only after the other clips' first tries", async () => {
    // Two dark clips take both places first; their later tries never finish here.
    const darkA = fakeVideo({ lightFrom: 99 });
    const darkB = fakeVideo({ lightFrom: 99 });
    const lightA = fakeVideo();
    const lightB = fakeVideo();
    const searchA = fakeVideo({ lightFrom: 99, stuckAfter: 0 });
    const searchB = fakeVideo({ lightFrom: 99, stuckAfter: 0 });
    useFakes([
      darkA.video,
      darkB.video,
      lightA.video,
      lightB.video,
      searchA.video,
      searchB.video,
    ]);
    void clipPoster("/dark-a.mp4");
    void clipPoster("/dark-b.mp4");
    expect(
      await Promise.all([
        clipPoster("/light-a.mp4"),
        clipPoster("/light-b.mp4"),
      ]),
    ).toEqual(["frame@1.5", "frame@1.5"]);
    expect(darkA.seeks).toEqual([1.5]);
    expect(darkA.video._released).toBe(true);
    expect(lightB.seeks).toEqual([1.5]);
  });

  it("uses a registered poster image without loading the video", async () => {
    const spy = vi.spyOn(document, "createElement");
    registerPosterImage("/set/c001.mp4", "/set/c001-poster.jpg");
    expect(await clipPoster("/set/c001.mp4", { width: 720 })).toBe(
      "/set/c001-poster.jpg",
    );
    expect(spy).not.toHaveBeenCalled();
  });
});
