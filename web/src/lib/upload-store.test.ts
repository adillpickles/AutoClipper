// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import type { UploadVideoOptions, VideoUpload } from "@/lib/api/types";

const uploadVideo = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => ({ uploadVideo }) };
});

import { ApiRequestError, SERVER_UNREACHABLE_MESSAGE } from "@/lib/api/errors";

import {
  canRetryUpload,
  cancelUpload,
  getUpload,
  removeUpload,
  resetUploadStore,
  retryUpload,
  startUpload,
  waitForUpload,
} from "./upload-store";

const SERVER_UPLOAD: VideoUpload = {
  upload_id: "upl_abc",
  filename: "vod.mp4",
  size_bytes: 12,
  duration_s: 360,
};

function video(name = "vod.mp4") {
  return new File(["0123456789ab"], name, { type: "video/mp4" });
}

/** An uploadVideo that reports halfway and waits until `finish` or abort. */
function controlledUpload() {
  let finish: (value: VideoUpload) => void = () => {};
  let fail: (error: unknown) => void = () => {};
  uploadVideo.mockImplementation(
    (_file: File, options?: UploadVideoOptions) =>
      new Promise<VideoUpload>((resolve, reject) => {
        options?.onProgress?.({ loaded: 6, total: 12, fraction: 0.5 });
        finish = resolve;
        fail = reject;
        options?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Upload cancelled.", "AbortError")),
        );
      }),
  );
  return {
    finish: (v: VideoUpload) => finish(v),
    fail: (e: unknown) => fail(e),
  };
}

afterEach(() => {
  resetUploadStore();
  uploadVideo.mockReset();
});

describe("upload store", () => {
  it("tracks progress and keeps a finished upload across a reload", async () => {
    const control = controlledUpload();
    const key = startUpload(video());
    expect(getUpload(key)).toMatchObject({
      status: "uploading",
      filename: "vod.mp4",
      size: 12,
      progress: { fraction: 0.5 },
    });
    const waiting = waitForUpload(key);
    control.finish(SERVER_UPLOAD);
    await expect(waiting).resolves.toEqual(SERVER_UPLOAD);
    expect(getUpload(key)).toMatchObject({
      status: "done",
      upload: SERVER_UPLOAD,
    });

    // A reload empties the module; sessionStorage still has the finished upload.
    const saved = sessionStorage.getItem("autoclipper.uploads");
    resetUploadStore();
    sessionStorage.setItem("autoclipper.uploads", saved ?? "");
    expect(getUpload(key)).toMatchObject({
      status: "done",
      upload: SERVER_UPLOAD,
    });
    expect(canRetryUpload(key)).toBe(false);
    await expect(waitForUpload(key)).resolves.toEqual(SERVER_UPLOAD);
  });

  it("reports a failure and retries with the same file", async () => {
    const control = controlledUpload();
    const key = startUpload(video());
    const waiting = waitForUpload(key);
    control.fail(
      new ApiRequestError(422, {
        code: "invalid_video_upload",
        message: "That file isn't a usable video.",
        details: null,
      }),
    );
    await expect(waiting).rejects.toBeTruthy();
    expect(getUpload(key)).toMatchObject({
      status: "failed",
      error: "That file isn't a usable video.",
    });
    await expect(waitForUpload(key)).rejects.toThrow(
      "That file isn't a usable video.",
    );

    const again = controlledUpload();
    retryUpload(key);
    expect(getUpload(key)?.status).toBe("uploading");
    again.finish(SERVER_UPLOAD);
    await expect(waitForUpload(key)).resolves.toEqual(SERVER_UPLOAD);
    expect(uploadVideo).toHaveBeenCalledTimes(2);
  });

  it("says the server can't be reached when an upload gets no answer", async () => {
    const control = controlledUpload();
    const key = startUpload(video());
    const waiting = waitForUpload(key);
    control.fail(new TypeError("Network error during upload."));
    await expect(waiting).rejects.toBeTruthy();
    const message = `Upload failed before finishing. ${SERVER_UNREACHABLE_MESSAGE}`;
    expect(getUpload(key)).toMatchObject({ status: "failed", error: message });
    await expect(waitForUpload(key)).rejects.toThrow(message);
  });

  it("cancels and removes uploads", async () => {
    controlledUpload();
    const key = startUpload(video());
    const waiting = waitForUpload(key);
    cancelUpload(key);
    await expect(waiting).rejects.toBeTruthy();
    expect(getUpload(key)?.status).toBe("cancelled");

    const other = startUpload(video("other.mkv"));
    const pending = waitForUpload(other);
    removeUpload(other);
    await expect(pending).rejects.toBeTruthy();
    expect(getUpload(other)).toBeNull();
    await expect(waitForUpload("local_missing")).rejects.toThrow(
      "Upload not found.",
    );
  });
});
