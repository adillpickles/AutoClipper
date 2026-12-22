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

import { ApiRequestError } from "@/lib/api/errors";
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
  vi.restoreAllMocks();
  resetUploadStore();
  uploadVideo.mockReset();
  window.sessionStorage.clear();
});

describe("upload store with hostile storage and responses", () => {
  it("ignores corrupt or incomplete session entries", () => {
    const key = "local_abc";
    for (const payload of [
      "not json",
      "null",
      "[]",
      "42",
      JSON.stringify({ [key]: "bad" }),
      JSON.stringify({ [key]: { upload_id: "upl_x" } }),
      JSON.stringify({
        [key]: { upload_id: "", filename: "vod.mp4", size_bytes: 1 },
      }),
      JSON.stringify({
        [key]: { upload_id: "upl_x", filename: 5, size_bytes: 1 },
      }),
      JSON.stringify({
        [key]: { upload_id: "upl_x", filename: "vod.mp4", size_bytes: "1" },
      }),
    ]) {
      window.sessionStorage.setItem("autoclipper.uploads", payload);
      expect(getUpload(key)).toBeNull();
    }
    window.sessionStorage.setItem(
      "autoclipper.uploads",
      JSON.stringify({ [key]: SERVER_UPLOAD }),
    );
    expect(getUpload(key)).toMatchObject({
      status: "done",
      upload: SERVER_UPLOAD,
      filename: "vod.mp4",
      size: 12,
    });
  });

  it("survives sessionStorage throwing on read and write", async () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(getUpload("local_missing")).toBeNull();
    getItem.mockRestore();

    const control = controlledUpload();
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    const key = startUpload(video());
    control.finish(SERVER_UPLOAD);
    await expect(waitForUpload(key)).resolves.toEqual(SERVER_UPLOAD);
    expect(getUpload(key)?.status).toBe("done");
    setItem.mockRestore();
  });

  it("handles failures, retries and missing keys safely", async () => {
    retryUpload("missing");
    cancelUpload("missing");
    removeUpload("missing");
    expect(canRetryUpload("missing")).toBe(false);
    await expect(waitForUpload("missing")).rejects.toThrow("Upload not found.");

    const control = controlledUpload();
    const key = startUpload(video());
    expect(canRetryUpload(key)).toBe(true);
    const waiting = waitForUpload(key);
    control.fail(
      new ApiRequestError(422, {
        code: "invalid_video_upload",
        message: "Bad video.",
        details: null,
      }),
    );
    await expect(waiting).rejects.toThrow("Bad video.");
    retryUpload(key);
    expect(getUpload(key)?.status).toBe("uploading");
    // Retrying while uploading is a no-op.
    retryUpload(key);
    expect(uploadVideo).toHaveBeenCalledTimes(2);
    control.finish(SERVER_UPLOAD);
    await expect(waitForUpload(key)).resolves.toEqual(SERVER_UPLOAD);
    // A finished upload in memory is not retried by accident while uploading.
    expect(getUpload(key)?.error).toBeNull();
  });

  it("rejects a cancelled upload with a cancellation message", async () => {
    controlledUpload();
    const key = startUpload(video());
    cancelUpload(key);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(waitForUpload(key)).rejects.toThrow(/cancel/i);
  });
});
