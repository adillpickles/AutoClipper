// @vitest-environment jsdom

// A change made in Settings reaches every page that reads the profiles through lib/profiles.ts:
// the start page's presets and the setup page's loader. Runs against the in-browser mock, which
// keeps the profiles in localStorage like a server keeps them in its database.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Activity, type MouseEvent, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SettingsView } from "@/components/settings-view";
import { StartComposer } from "@/components/start/start-composer";
import type { ApiClient } from "@/lib/api/client";
import { createMockClient, resetMockStore } from "@/lib/api/mock";
import { loadProfiles, pickProfile } from "@/lib/profiles";
import { resetUploadStore } from "@/lib/upload-store";

const state = vi.hoisted(() => ({ client: null as ApiClient | null }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event: MouseEvent) => event.preventDefault()}
      {...rest}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return { ...actual, getApiClient: () => state.client };
});

beforeEach(() => {
  resetMockStore();
  resetUploadStore();
  state.client = createMockClient(Date.now, 1);
});

afterEach(() => {
  cleanup();
});

async function openSettings() {
  render(<SettingsView />);
  await screen.findByRole("list", { name: "Profiles" });
}

function menuFor(name: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `More actions for ${name}` }),
  );
  return screen.getByRole("menu");
}

describe("profiles edited in Settings", () => {
  it("show up as presets on the start page and in the setup page's list", async () => {
    await openSettings();

    // A new profile, named and made the default.
    fireEvent.click(screen.getByRole("button", { name: "New profile" }));
    const name = screen.getByRole("textbox", { name: "Profile name" });
    fireEvent.change(name, { target: { value: "Stream recap" } });
    fireEvent.keyDown(name, { key: "Enter" });
    fireEvent.click(
      within(menuFor("Stream recap")).getByRole("menuitem", {
        name: "Make default",
      }),
    );
    // A built-in renamed.
    fireEvent.click(
      within(menuFor("Highlights")).getByRole("menuitem", { name: "Rename" }),
    );
    const rename = screen.getByRole("textbox", { name: "Profile name" });
    fireEvent.change(rename, { target: { value: "Recaps" } });
    fireEvent.keyDown(rename, { key: "Enter" });
    await screen.findByText("Saved");
    cleanup();

    // The setup page's loader.
    const saved = await loadProfiles();
    expect(saved.profiles.map((p) => p.name)).toEqual([
      "Clips",
      "Clips + highlights",
      "Recaps",
      "Stream recap",
    ]);
    expect(pickProfile(saved, null).name).toBe("Stream recap");

    // The start page: the presets, with the new default picked.
    render(<StartComposer />);
    const recap = await screen.findByRole("radio", { name: "Stream recap" });
    expect(recap.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Recaps" })).toBeTruthy();
  });

  it("are saved when Settings is left before the pause ends", async () => {
    await openSettings();
    fireEvent.click(
      within(screen.getByTestId("profile-editor")).getByRole("switch", {
        name: "Highlights video",
      }),
    );
    // Leave at once: the waiting edit is saved, and a page that loads right away waits for it.
    cleanup();
    const saved = await loadProfiles();
    expect(saved.profiles[0].outputs).toEqual({
      clips: true,
      highlights: true,
    });
  });

  it("reach a start page kept in the background when it's shown again", async () => {
    const { rerender } = render(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await screen.findByRole("radio", { name: "Clips" });
    // Navigating to Settings hides the start page instead of unmounting it.
    rerender(
      <Activity mode="hidden">
        <StartComposer />
      </Activity>,
    );
    await act(async () => {
      await state.client!.updateProfiles({
        profiles: (await state.client!.getProfiles()).profiles,
        default_profile_id: "highlights",
      });
    });
    rerender(
      <Activity mode="visible">
        <StartComposer />
      </Activity>,
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("radio", { name: "Highlights" })
          .getAttribute("aria-checked"),
      ).toBe("true"),
    );
  });
});
