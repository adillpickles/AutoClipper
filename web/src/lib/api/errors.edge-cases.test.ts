import { describe, expect, it } from "vitest";

import {
  ApiRequestError,
  isDesktopApp,
  missingCredentials,
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "./errors";

describe("API error helpers with unusual inputs", () => {
  it("constructs a proper Error subclass", () => {
    const error = new ApiRequestError(422, {
      code: "invalid_vod_link",
      message: "Bad link.",
      details: { field: "vod" },
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ApiRequestError");
    expect(error.status).toBe(422);
    expect(error.message).toBe("Bad link.");
    expect(error.error).toEqual({
      code: "invalid_vod_link",
      message: "Bad link.",
      details: { field: "vod" },
    });
  });

  it("maps only ApiRequestError to the server's message", () => {
    expect(
      requestErrorMessage(
        new ApiRequestError(500, {
          code: "internal_error",
          message: "Server broke.",
          details: null,
        }),
      ),
    ).toBe("Server broke.");
    for (const error of [
      new Error("offline"),
      new TypeError("Failed to fetch"),
      null,
      undefined,
      "offline",
      { status: 500 },
    ]) {
      expect(requestErrorMessage(error)).toBe(SERVER_UNREACHABLE_MESSAGE);
    }
  });

  it("reads missing credential names defensively", () => {
    expect(
      missingCredentials({
        code: "twitch_credentials_missing",
        message: "",
        details: { missing: ["A", 2, null] },
      }),
    ).toEqual(["A", "2", "null"]);
    for (const error of [
      null,
      undefined,
      { code: "x", message: "", details: null },
      { code: "x", message: "", details: {} },
      { code: "x", message: "", details: { missing: [] } },
      { code: "x", message: "", details: { missing: "A" } },
    ]) {
      expect(missingCredentials(error)).toEqual([
        "TWITCH_CLIENT_ID",
        "TWITCH_CLIENT_SECRET",
      ]);
    }
  });

  it("detects the desktop build from the environment flag", () => {
    const saved = process.env.NEXT_PUBLIC_DESKTOP_APP;
    try {
      delete process.env.NEXT_PUBLIC_DESKTOP_APP;
      expect(isDesktopApp()).toBe(false);
      process.env.NEXT_PUBLIC_DESKTOP_APP = "0";
      expect(isDesktopApp()).toBe(false);
      process.env.NEXT_PUBLIC_DESKTOP_APP = "1";
      expect(isDesktopApp()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_DESKTOP_APP;
      else process.env.NEXT_PUBLIC_DESKTOP_APP = saved;
    }
  });
});
