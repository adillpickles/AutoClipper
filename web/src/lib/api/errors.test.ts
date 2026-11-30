import { describe, expect, it } from "vitest";

import {
  ApiRequestError,
  missingCredentials,
  requestErrorMessage,
  SERVER_UNREACHABLE_MESSAGE,
} from "./errors";

describe("API error text", () => {
  it("uses the server's message, or the standard server-down body", () => {
    expect(SERVER_UNREACHABLE_MESSAGE).toBe(
      "Can't reach the server. Check that AutoClipper is running, then try again.",
    );
    expect(requestErrorMessage(new TypeError("Failed to fetch"))).toBe(
      SERVER_UNREACHABLE_MESSAGE,
    );
    expect(
      requestErrorMessage(
        new ApiRequestError(502, {
          code: "upstream_unavailable",
          message: "Twitch isn't responding right now.",
          details: null,
        }),
      ),
    ).toBe("Twitch isn't responding right now.");
  });

  it("names the missing Twitch settings from the error, or both by default", () => {
    expect(
      missingCredentials({
        code: "twitch_credentials_missing",
        message: "",
        details: { missing: ["TWITCH_CLIENT_SECRET"] },
      }),
    ).toEqual(["TWITCH_CLIENT_SECRET"]);
    expect(missingCredentials(null)).toEqual([
      "TWITCH_CLIENT_ID",
      "TWITCH_CLIENT_SECRET",
    ]);
  });
});
