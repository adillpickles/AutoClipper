// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TWITCH_CREDENTIALS_DOCS_URL } from "@/lib/api/errors";

import { CredentialsHelp } from "./credentials-help";

describe("CredentialsHelp", () => {
  const original = process.env.NEXT_PUBLIC_DESKTOP_APP;

  afterEach(() => {
    cleanup();
    if (original === undefined) {
      delete process.env.NEXT_PUBLIC_DESKTOP_APP;
    } else {
      process.env.NEXT_PUBLIC_DESKTOP_APP = original;
    }
  });

  it("links developers to the setup docs", () => {
    delete process.env.NEXT_PUBLIC_DESKTOP_APP;
    render(<CredentialsHelp missing={["TWITCH_CLIENT_ID"]} />);
    expect(
      screen
        .getByRole("link", { name: /how to set them up/i })
        .getAttribute("href"),
    ).toBe(TWITCH_CREDENTIALS_DOCS_URL);
  });

  it("sends the Windows app to Settings, where the keys are saved in place", () => {
    process.env.NEXT_PUBLIC_DESKTOP_APP = "1";
    render(<CredentialsHelp missing={["TWITCH_CLIENT_ID"]} />);
    expect(
      screen
        .getByRole("link", { name: /add your twitch keys/i })
        .getAttribute("href"),
    ).toBe("/settings#twitch-keys");
  });
});
