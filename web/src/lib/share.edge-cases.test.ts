// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildShareCaption,
  copyText,
  loadShareFile,
  menuPosition,
  shareCapability,
  shareVideo,
  twitchTimestamp,
  vodTimestampUrl,
  type ShareEnvironment,
} from "./share";

function domError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("share links under hostile inputs", () => {
  it("formats timestamps at every unit boundary and clamps bad numbers", () => {
    expect(twitchTimestamp(0.9)).toBe("0s");
    expect(twitchTimestamp(59.999)).toBe("59s");
    expect(twitchTimestamp(60)).toBe("1m0s");
    expect(twitchTimestamp(3599.9)).toBe("59m59s");
    expect(twitchTimestamp(3600)).toBe("1h0m0s");
    expect(twitchTimestamp(360000)).toBe("100h0m0s");
    for (const value of [-1, Number.NaN, Infinity, -Infinity]) {
      expect(twitchTimestamp(value)).toBe("0s");
    }
  });

  it("rejects invalid video ids and clamps YouTube timestamps", () => {
    for (const id of ["", "v123", "yt-short", "yt-AbCdEfGhIjK!", "abc"]) {
      expect(vodTimestampUrl(id, 10)).toBeNull();
    }
    expect(vodTimestampUrl("yt-AbCdEfGhIjK", -5)).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK&t=0s",
    );
    expect(vodTimestampUrl("yt-AbCdEfGhIjK", Number.NaN)).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK&t=0s",
    );
    expect(vodTimestampUrl("yt-AbCdEfGhIjK", Infinity)).toBe(
      "https://www.youtube.com/watch?v=AbCdEfGhIjK&t=0s",
    );
    expect(vodTimestampUrl("9000000001", Number.NaN)).toBe(
      "https://www.twitch.tv/videos/9000000001?t=0s",
    );
  });

  it("builds captions with unicode, blank fields and unknown ids", () => {
    const longTitle = "加藤純一".repeat(80);
    expect(
      buildShareCaption({
        title: `  ${longTitle}  `,
        channel: "  Streamer  ",
        videoId: "9000000001",
        startS: 0,
      }),
    ).toBe(
      `${longTitle} · Streamer on Twitch\nWatch it on the VOD: https://www.twitch.tv/videos/9000000001?t=0s`,
    );
    expect(
      buildShareCaption({
        title: "  ",
        channel: "  ",
        videoId: "bad-id",
      }),
    ).toBe("Stream moment");
    expect(
      buildShareCaption({ title: "Moment", channel: "C", videoId: "bad-id" }),
    ).toBe("Moment · C on Twitch");
  });
});

describe("share file loading and sharing", () => {
  it("checks declared and actual sizes, including malformed headers", async () => {
    const ok = () => new Response("abc", { status: 200 });
    const missingLength = vi.fn(async () => ok());
    expect(
      (
        await loadShareFile(
          "/f",
          "c.mp4",
          { fetch: missingLength as unknown as typeof fetch },
          3,
        )
      )?.size,
    ).toBe(3);
    for (const header of ["abc", "-5", "", "0"]) {
      const malformed = vi.fn(
        async () =>
          new Response("ab", {
            status: 200,
            headers: { "Content-Length": header },
          }),
      );
      expect(
        (
          await loadShareFile(
            "/f",
            "c.mp4",
            { fetch: malformed as unknown as typeof fetch },
            2,
          )
        )?.size,
      ).toBe(2);
    }
    const tooLarge = vi.fn(
      async () =>
        new Response("abc", {
          status: 200,
          headers: { "Content-Length": "4" },
        }),
    );
    expect(
      await loadShareFile(
        "/f",
        "c.mp4",
        { fetch: tooLarge as unknown as typeof fetch },
        3,
      ),
    ).toBeNull();
    const empty = vi.fn(async () => new Response("", { status: 200 }));
    expect(
      await loadShareFile("/f", "c.mp4", {
        fetch: empty as unknown as typeof fetch,
      }),
    ).toBeNull();
  });

  it("handles canShare throwing and share errors for files and text", async () => {
    const file = new File([new Uint8Array([1])], "clip.mp4", {
      type: "video/mp4",
    });
    const share = vi.fn(async () => {});
    const env: ShareEnvironment = {
      share,
      canShare: (data) => {
        if (data?.files) throw new TypeError("no files");
        return true;
      },
    };
    expect(
      await shareVideo({
        file,
        title: "t",
        caption: "c",
        link: "l",
        env,
      }),
    ).toEqual({ kind: "shared-text" });
    expect(share).toHaveBeenCalledWith({ title: "t", text: "c", url: "l" });

    const textThrows = vi.fn(async () => {});
    expect(
      await shareVideo({
        file,
        title: "t",
        caption: "c",
        link: null,
        env: {
          share: textThrows,
          canShare: () => {
            throw new Error("bad");
          },
        },
      }),
    ).toEqual({ kind: "unsupported" });
    expect(textThrows).not.toHaveBeenCalled();

    const notAllowed = vi.fn(async () => {
      throw domError("NotAllowedError");
    });
    expect(
      await shareVideo({
        file: null,
        title: "t",
        caption: "c",
        link: null,
        env: { share: notAllowed },
      }),
    ).toEqual({ kind: "retry" });
    const weird = vi.fn(async () => {
      throw "not an object";
    });
    expect(
      await shareVideo({
        file: null,
        title: "t",
        caption: "c",
        link: null,
        env: { share: weird },
      }),
    ).toEqual({ kind: "failed" });
  });

  it("uses the legacy copy path when the clipboard rejects", async () => {
    const writeText = vi.fn(async () => {
      throw domError("NotAllowedError");
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.focus();
    await expect(copyText("hello", { writeText })).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.activeElement).toBe(button);
    button.remove();
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  });

  it("keeps menus inside tiny viewports and at viewport edges", () => {
    const trigger = { left: 0, right: 10, top: 0, bottom: 10 };
    expect(
      menuPosition(
        trigger,
        { width: 500, height: 500 },
        { width: 300, height: 300 },
        "bottom",
        "start",
      ),
    ).toEqual({ left: 8, top: 8 });
    expect(
      menuPosition(
        { left: -100, right: -10, top: 500, bottom: 510 },
        { width: 100, height: 100 },
        { width: 300, height: 600 },
        "bottom",
        "end",
      ),
    ).toEqual({ left: 8, top: 392 });
    expect(shareCapability({ share: vi.fn() })).toBe("text");
    expect(shareCapability({})).toBe("none");
  });
});
