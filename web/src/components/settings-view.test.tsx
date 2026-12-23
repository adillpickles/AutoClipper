// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { groupInView } from "@/components/settings/settings-nav";
import { SettingsView } from "@/components/settings-view";
import { ApiRequestError } from "@/lib/api/client";
import type {
  AiHelperSettings,
  AppSettings,
  Health,
  Profile,
  ProfileSettings,
  StorageUsage,
} from "@/lib/api/types";
import { ONBOARDING_OPEN_EVENT } from "@/lib/onboarding";
import { BUILTIN_PROFILES } from "@/lib/profiles";
import { SAMPLE_TOUR_EVENT } from "@/lib/sample-mode";

const state = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getStorage: vi.fn(),
  cleanupStorage: vi.fn(),
  getProfiles: vi.fn(),
  updateProfiles: vi.fn(),
  getHealth: vi.fn(),
  getAiHelper: vi.fn(),
  updateAiHelper: vi.fn(),
  checkAiKey: vi.fn(),
  mock: false,
  sample: false,
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    isMockMode: () => state.mock,
    isSampleMode: () => state.sample,
    getApiClient: () => ({
      getSettings: state.getSettings,
      updateSettings: state.updateSettings,
      getStorage: state.getStorage,
      cleanupStorage: state.cleanupStorage,
      getProfiles: state.getProfiles,
      updateProfiles: state.updateProfiles,
      getHealth: state.getHealth,
      // Settings → Twitch keys (#355) asks whether keys are set.
      getPreflight: async () => ({ status: "ok", checks: [] }),
      getAiHelper: state.getAiHelper,
      updateAiHelper: state.updateAiHelper,
      checkAiKey: state.checkAiKey,
    }),
  };
});

const FOLDER = "D:\\Clips\\AutoClipper";
/** Longer than the auto-save pause. */
const SAVE_WAIT = { timeout: 3000 };

const HEALTH: Health = {
  status: "ok",
  schema_version: "1.2",
  job_runner: "mock",
  captions_available: true,
  caption_styles: ["classic", "bold", "karaoke", "boxed", "minimal"],
  layouts: ["center_crop", "stacked", "fit", "screenshare"],
};

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { output_folder: null, last_copy: null, ...overrides };
}

function storageUsage(overrides: Partial<StorageUsage> = {}): StorageUsage {
  return {
    groups: [
      { id: "source_media", bytes: 1024, deletable: true },
      { id: "renders", bytes: 0, deletable: true },
      { id: "working", bytes: 0, deletable: true },
      { id: "kept", bytes: 0, deletable: false },
      { id: "output_folder", bytes: 0, deletable: false },
    ],
    vods: [],
    free_bytes: 1024 * 1024,
    busy: false,
    ...overrides,
  };
}

function aiHelper(overrides: Partial<AiHelperSettings> = {}): AiHelperSettings {
  return {
    enabled: false,
    provider: "deepseek",
    key_saved: false,
    providers: [
      {
        provider: "deepseek",
        label: "DeepSeek",
        model_label: "DeepSeek V4.1 Flash",
      },
    ],
    ...overrides,
  };
}

function custom(id: string, name: string, extra: Partial<Profile> = {}) {
  return {
    ...BUILTIN_PROFILES[0],
    profile_id: id,
    name,
    builtin: false,
    ...extra,
  };
}

function profiles(extra: Profile[] = [], defaultId = "clips"): ProfileSettings {
  return {
    profiles: [...structuredClone(BUILTIN_PROFILES), ...extra],
    default_profile_id: defaultId,
  };
}

/** The body of the last `PUT /profiles`. */
function lastSaved(): ProfileSettings {
  const calls = state.updateProfiles.mock.calls;
  return calls[calls.length - 1][0] as ProfileSettings;
}

function folderInput(): HTMLInputElement {
  return screen.getByRole("textbox", { name: "Output folder" });
}

async function profileList() {
  return screen.findByRole("list", { name: "Profiles" });
}

function row(name: string): HTMLElement {
  const rows = screen.getAllByTestId("profile-row");
  const match = rows.find(
    (element) =>
      within(element).queryByRole("button", { name: new RegExp(`^${name}`) }) ??
      null,
  );
  if (!match) throw new Error(`No profile row named ${name}`);
  return match;
}

function editor(): HTMLElement {
  return screen.getByTestId("profile-editor");
}

function openMenu(name: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `More actions for ${name}` }),
  );
  return screen.getByRole("menu");
}

beforeEach(() => {
  state.mock = false;
  state.getSettings.mockResolvedValue(settings());
  state.getStorage.mockResolvedValue(storageUsage());
  state.getProfiles.mockResolvedValue(profiles());
  state.getHealth.mockResolvedValue(HEALTH);
  state.getAiHelper.mockResolvedValue(aiHelper());
  state.updateProfiles.mockImplementation(async (body: ProfileSettings) =>
    structuredClone(body),
  );
});

afterEach(() => {
  window.history.replaceState(null, "", window.location.pathname); // a followed link's #section
  cleanup();
  vi.clearAllMocks();
  state.getSettings.mockReset();
  state.updateSettings.mockReset();
  state.getStorage.mockReset();
  state.cleanupStorage.mockReset();
  state.getProfiles.mockReset();
  state.updateProfiles.mockReset();
  state.getHealth.mockReset();
  state.getAiHelper.mockReset();
  state.updateAiHelper.mockReset();
  state.checkAiKey.mockReset();
});

describe("SettingsView: loading", () => {
  it("shows a loading state, then the profiles and the folder", async () => {
    render(<SettingsView />);
    expect(screen.getByText("Loading settings…")).toBeTruthy();
    // No page title on screen; the heading is for screen readers.
    expect(screen.getByRole("heading", { level: 1 }).className).toContain(
      "sr-only",
    );

    const list = await profileList();
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(folderInput()).toBeTruthy();
  });

  it("offers a retry when the settings can't be loaded", async () => {
    state.getSettings
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(settings());
    render(<SettingsView />);

    // The app's standard words for a server it can't reach.
    expect(await screen.findByText("Couldn't load settings")).toBeTruthy();
    expect(
      screen.getByText(
        "Can't reach the server. Check that AutoClipper is running, then try again.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await profileList()).toBeTruthy();
    expect(state.getSettings).toHaveBeenCalledTimes(2);
  });

  it("ends with Help, whose How it works row opens the page", async () => {
    render(<SettingsView />);
    await profileList();
    const help = screen.getByRole("region", { name: "Help" });
    expect(
      within(help)
        .getByRole("link", { name: /^How it works/ })
        .getAttribute("href"),
    ).toBe("/how-it-works");
  });

  it("lists its groups in a column that jumps to each, Help without scrolling", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    // jsdom has no layout, so every group's top is 0 and the scroll spy's first frame would
    // mark the last group. Hold that frame: this test checks the starting group and the clicks.
    const frame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 0);
    onTestFinished(() => frame.mockRestore());
    render(<SettingsView />);
    await profileList();
    // The Twitch keys group (#355) loads its own state; let it settle first.
    await screen.findByTestId("twitch-keys-form");
    const nav = screen.getByRole("navigation", { name: "On this page" });
    const list = within(nav).getByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(6);
    const links = within(list).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Profiles", "#profiles"],
      ["Output folder", "#output-folder"],
      ["Storage", "#storage"],
      ["Twitch keys", "#twitch-keys"],
      ["AI helper", "#ai-helper"],
      ["Help", "#help"],
    ]);
    // Each link's target is on the page.
    for (const link of links) {
      expect(
        document.getElementById(link.getAttribute("href")!.slice(1)),
      ).not.toBeNull();
    }
    expect(links[0].getAttribute("aria-current")).toBe("location");

    const help = links.length - 1;
    fireEvent.click(links[help]);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(document.getElementById("help"));
    expect(scrolled.mock.calls[0][0]).toMatchObject({
      behavior: "smooth",
      block: "start",
    });
    expect(links[help].getAttribute("aria-current")).toBe("location");
    expect(links[0].getAttribute("aria-current")).toBeNull();
    expect(document.activeElement).toBe(document.getElementById("help"));
  });

  it("labels its navigation menu and marks the current section with the nav accent", async () => {
    // Hold the scroll spy's first frame so the starting section stays marked (jsdom has no
    // layout, so every section's top would read 0).
    const frame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 0);
    onTestFinished(() => frame.mockRestore());
    render(<SettingsView />);
    await profileList();
    await screen.findByTestId("twitch-keys-form");

    const nav = screen.getByRole("navigation", { name: "On this page" });
    // The visible caption names the landmark.
    const caption = within(nav).getByText("On this page");
    expect(nav.getAttribute("aria-labelledby")).toBe(caption.id);
    const links = within(nav).getAllByRole("link");
    // The current section is tinted violet with a bar on its left edge; the others are quiet.
    expect(links[0].getAttribute("aria-current")).toBe("location");
    expect(links[0].className).toContain("bg-accent-soft");
    expect(links[0].className).toContain("before:bg-accent");
    expect(links[1].className).not.toContain("bg-accent-soft");
    expect(links[1].className).toContain("text-ink-secondary");
    // Heavier than the page's own lists, and the current one heavier still.
    expect(links[0].className).toContain("font-semibold");
    expect(links[1].className).toContain("font-medium");
  });

  it("jumps to a section at once under reduced motion", async () => {
    const scrolled = vi.fn();
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    onTestFinished(() => {
      Element.prototype.scrollIntoView = originalScroll;
    });
    const frame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 0);
    onTestFinished(() => frame.mockRestore());
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("reduce"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    onTestFinished(() => {
      window.matchMedia = originalMatchMedia;
    });

    render(<SettingsView />);
    await profileList();
    await screen.findByTestId("twitch-keys-form");
    const nav = screen.getByRole("navigation", { name: "On this page" });
    const links = within(nav).getAllByRole("link");
    const help = links.length - 1;
    fireEvent.click(links[help]);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.calls[0][0]).toMatchObject({
      behavior: "auto",
      block: "start",
    });
    expect(links[help].getAttribute("aria-current")).toBe("location");
  });

  it("keeps the clicked group marked at the page's end until the user scrolls", async () => {
    render(<SettingsView />);
    await profileList();
    await screen.findByTestId("twitch-keys-form");
    const links = within(
      screen.getByRole("navigation", { name: "On this page" }),
    ).getAllByRole("link");
    const marked = () =>
      links.findIndex((l) => l.getAttribute("aria-current") === "location");
    // The page's end is in view, where the last group is marked by position.
    const page = document.documentElement;
    Object.defineProperty(page, "scrollHeight", {
      configurable: true,
      value: window.innerHeight + 1,
    });
    onTestFinished(() => {
      Reflect.deleteProperty(page, "scrollHeight");
    });
    const beforeLast = links.length - 2;

    fireEvent.click(links[beforeLast]);
    fireEvent.scroll(window);
    expect(marked()).toBe(beforeLast);

    fireEvent.wheel(window);
    fireEvent.scroll(window);
    expect(marked()).toBe(links.length - 1);
  });

  it("marks the group in view", () => {
    // Tops of Profiles, Output folder and Help, in px from the window's top.
    expect(groupInView([0, 900, 1400], false)).toBe(0);
    expect(groupInView([-800, 100, 600], false)).toBe(1);
    expect(groupInView([-1400, -500, 300], false)).toBe(1);
    // Help can't reach the top at the end of the page, so the end marks it.
    expect(groupInView([-1400, -500, 300], true)).toBe(2);
    expect(groupInView([], false)).toBe(-1);
  });

  it("keeps Help when the settings can't be loaded", async () => {
    state.getSettings.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SettingsView />);
    expect(await screen.findByText("Couldn't load settings")).toBeTruthy();
    expect(screen.getByRole("link", { name: /^How it works/ })).toBeTruthy();
  });

  it("shows only the folder on a server without profiles", async () => {
    state.getProfiles.mockRejectedValue(
      new ApiRequestError(404, {
        code: "internal_error",
        message: "Server returned HTTP 404.",
        details: null,
      }),
    );
    // A server that old has no AI helper either (#385).
    state.getAiHelper.mockRejectedValue(
      new ApiRequestError(404, {
        code: "internal_error",
        message: "Server returned HTTP 404.",
        details: null,
      }),
    );
    render(<SettingsView />);

    expect(
      await screen.findByRole("textbox", { name: "Output folder" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Profiles" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "On this page" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((l) => l.textContent),
    ).toEqual(["Output folder", "Storage", "Twitch keys", "Help"]);
  });
});

describe("SettingsView: profiles", () => {
  it("lists the profiles with a summary and the default, and edits the default", async () => {
    state.getProfiles.mockResolvedValue(
      profiles(
        [
          custom("recap", "Recap", {
            outputs: { clips: true, highlights: true },
            caption_style: "bold",
          }),
        ],
        "recap",
      ),
    );
    render(<SettingsView />);
    await profileList();

    expect(
      within(row("Recap")).getByText(
        "Clips + highlights · Split facecam · Bold captions · Auto",
      ),
    ).toBeTruthy();
    expect(within(row("Recap")).getByText("Default")).toBeTruthy();
    expect(within(row("Clips")).queryByText("Default")).toBeNull();
    expect(
      within(row("Highlights")).getByText("Classic captions · Auto"),
    ).toBeTruthy();

    // The default is selected and open in the editor.
    const selected = within(row("Recap")).getByRole("button", {
      name: /^Recap/,
    });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(
      within(row("Highlights"))
        .getByRole("button", { name: /^Highlights/ })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(screen.getByRole("region", { name: "Recap options" })).toBeTruthy();

    fireEvent.click(
      within(row("Highlights")).getByRole("button", { name: /^Highlights/ }),
    );
    expect(
      screen.getByRole("region", { name: "Highlights options" }),
    ).toBeTruthy();
  });

  it("offers the layouts and caption styles the server renders", async () => {
    render(<SettingsView />);
    await profileList();

    const layouts = within(editor()).getByRole("radiogroup", {
      name: "Layout",
    });
    expect(
      within(layouts)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-label")),
    ).toEqual(["Split facecam", "Fill", "Full frame", "Screen share"]);
    const styles = within(editor()).getByRole("radiogroup", {
      name: "Caption style",
    });
    expect(within(styles).getAllByRole("radio")).toHaveLength(5);
  });

  it("shows each layout's example picture with a line on what it does, and the frame they come from", async () => {
    render(<SettingsView />);
    await profileList();

    const layouts = within(editor()).getByRole("radiogroup", {
      name: "Layout",
    });
    const fill = within(layouts).getByRole("radio", { name: "Fill" });
    expect(fill.querySelector("img")?.getAttribute("src")).toBe(
      "/layouts/center_crop.svg",
    );
    // Under each layout's name on a wide screen (and read with it by a screen reader).
    const description = document.getElementById(
      fill.getAttribute("aria-describedby")!,
    );
    expect(description?.textContent).toBe(
      "Zooms into the middle to fill the screen",
    );
    expect(
      within(editor()).getByText("Example frame, shown in each layout"),
    ).toBeTruthy();
    expect(
      within(editor()).getByRole("img", { name: /example of a game stream/ }),
    ).toBeTruthy();
    // No panels around the list or the editor.
    expect(editor().closest(".bg-surface-panel")).toBeNull();
    expect((await profileList()).closest(".bg-surface-panel")).toBeNull();
  });

  it("saves caption colours and placement with the profile", async () => {
    state.getHealth.mockResolvedValue({ ...HEALTH, caption_options: true });
    render(<SettingsView />);
    await profileList();

    const colours = within(editor()).getByRole("group", {
      name: "Caption colours and placement",
    });
    fireEvent.click(
      within(
        within(colours).getByRole("radiogroup", { name: "Text" }),
      ).getByRole("radio", { name: "Yellow" }),
    );
    fireEvent.click(within(colours).getByRole("radio", { name: "Middle" }));
    // The style samples show the colour too.
    const styles = within(editor()).getByRole("radiogroup", {
      name: "Caption style",
    });
    expect(
      (
        within(styles)
          .getByRole("radio", { name: "Classic" })
          .querySelector("[data-sample-style]") as HTMLElement
      ).style.color,
    ).toBe("rgb(255, 230, 0)");

    await waitFor(
      () => expect(state.updateProfiles).toHaveBeenCalled(),
      SAVE_WAIT,
    );
    expect(lastSaved().profiles[0].caption_options).toEqual({
      text_color: "#FFE600",
      stroke_color: null,
      highlight_color: null,
      placement: "center",
    });
  });

  it("says caption colours need a newer server when it doesn't render them", async () => {
    render(<SettingsView />);
    await profileList();
    expect(
      within(editor()).getByTestId("caption-options-unsupported"),
    ).toBeTruthy();
  });

  it("auto-saves edits after a pause and shows a Saved tick", async () => {
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(editor()).getByRole("switch", { name: "Highlights video" }),
    );
    fireEvent.click(within(editor()).getByRole("radio", { name: "Bold" }));
    fireEvent.click(within(editor()).getByRole("radio", { name: "Fill" }));
    // The row shows the change at once; the save waits for the pause.
    expect(
      within(row("Clips")).getByText(
        "Clips + highlights · Fill · Bold captions · Auto",
      ),
    ).toBeTruthy();
    expect(state.updateProfiles).not.toHaveBeenCalled();

    await waitFor(
      () => expect(state.updateProfiles).toHaveBeenCalledTimes(1),
      SAVE_WAIT,
    );
    expect(lastSaved().profiles[0]).toMatchObject({
      profile_id: "clips",
      outputs: { clips: true, highlights: true },
      caption_style: "bold",
      layout: "center_crop",
    });
    expect(await screen.findByText("Saved")).toBeTruthy();
  });

  it("changes the clip length and turns captions off", async () => {
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(editor()).getByRole("button", {
        name: "Clip length: Auto (20–45s)",
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Long (60–90s)" }),
    );
    fireEvent.click(within(editor()).getByRole("switch", { name: "Captions" }));

    await waitFor(
      () => expect(state.updateProfiles).toHaveBeenCalled(),
      SAVE_WAIT,
    );
    expect(lastSaved().profiles[0]).toMatchObject({
      clip_length: "long",
      captions: false,
    });
    expect(
      within(row("Clips")).getByText("Split facecam · No captions · Long"),
    ).toBeTruthy();
  });

  it("keeps the edits when a save fails and saves them on Try again", async () => {
    state.updateProfiles.mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );
    render(<SettingsView />);
    await profileList();

    const highlights = within(editor()).getByRole("switch", {
      name: "Highlights video",
    });
    fireEvent.click(highlights);

    const alert = await screen.findByRole("alert", {}, SAVE_WAIT);
    expect(alert.textContent).toContain("Changes not saved.");
    expect(alert.textContent).toContain("Can't reach the server.");
    expect(highlights.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(state.updateProfiles).toHaveBeenCalledTimes(2);
    expect(lastSaved().profiles[0].outputs.highlights).toBe(true);
  });

  it("saves a waiting edit on pagehide instead of after the pause", async () => {
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(editor()).getByRole("switch", { name: "Highlights video" }),
    );
    expect(state.updateProfiles).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    expect(state.updateProfiles).toHaveBeenCalledTimes(1);
    expect(lastSaved().profiles[0].outputs.highlights).toBe(true);
  });

  it("brings back edits that couldn't be saved on leaving, with Try again", async () => {
    state.updateProfiles.mockRejectedValue(new TypeError("Failed to fetch"));
    const first = render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(editor()).getByRole("switch", { name: "Highlights video" }),
    );
    // Leaving before the pause ends: the save on the way out fails too.
    first.unmount();
    await waitFor(() => expect(state.updateProfiles).toHaveBeenCalledTimes(1));

    state.updateProfiles.mockImplementation(async (body: ProfileSettings) =>
      structuredClone(body),
    );
    render(<SettingsView />);
    await profileList();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Changes not saved.");
    expect(alert.textContent).toContain("Can't reach the server.");
    expect(
      within(editor())
        .getByRole("switch", { name: "Highlights video" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(lastSaved().profiles[0].outputs.highlights).toBe(true);

    // Shown once: the next visit starts from what the server has.
    cleanup();
    render(<SettingsView />);
    await profileList();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renames a profile in its row from the ⋯ menu", async () => {
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(openMenu("Highlights")).getByRole("menuitem", { name: "Rename" }),
    );
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Profile name",
    });
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Highlights");
    fireEvent.change(field, { target: { value: "  Recaps  " } });
    fireEvent.keyDown(field, { key: "Enter" });

    // Renames save at once.
    await waitFor(() => expect(state.updateProfiles).toHaveBeenCalledTimes(1));
    expect(lastSaved().profiles[2]).toMatchObject({
      profile_id: "highlights",
      name: "Recaps",
      builtin: true,
    });
    expect(row("Recaps")).toBeTruthy();
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");

    // Escape keeps the old name.
    fireEvent.click(
      within(openMenu("Recaps")).getByRole("menuitem", { name: "Rename" }),
    );
    const again = screen.getByRole("textbox", { name: "Profile name" });
    fireEvent.change(again, { target: { value: "Nope" } });
    fireEvent.keyDown(again, { key: "Escape" });
    expect(row("Recaps")).toBeTruthy();
    expect(state.updateProfiles).toHaveBeenCalledTimes(1);
  });

  it("opens on a new profile, being named, from the start page's + (?new=1)", async () => {
    window.history.pushState({}, "", "/settings?new=1");
    try {
      render(<SettingsView />);
      const field = await screen.findByRole("textbox", {
        name: "Profile name",
      });
      expect(field).toBeTruthy();
      // The parameter is gone, so a reload doesn't add another.
      expect(window.location.search).toBe("");
      fireEvent.change(field, { target: { value: "Shorts" } });
      fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(() =>
        expect(lastSaved().profiles.map((p) => p.name)).toEqual([
          "Clips",
          "Clips + highlights",
          "Highlights",
          "Shorts",
        ]),
      );
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("creates a profile, makes it the default and deletes it", async () => {
    render(<SettingsView />);
    await profileList();

    fireEvent.click(screen.getByRole("button", { name: "New profile" }));
    const field = screen.getByRole("textbox", { name: "Profile name" });
    fireEvent.change(field, { target: { value: "Stream recap" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() =>
      expect(lastSaved().profiles.map((p) => p.name)).toEqual([
        "Clips",
        "Clips + highlights",
        "Highlights",
        "Stream recap",
      ]),
    );
    const created = lastSaved().profiles[3];
    expect(created.builtin).toBe(false);
    expect(created.profile_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(
      screen.getByRole("region", { name: "Stream recap options" }),
    ).toBeTruthy();

    fireEvent.click(
      within(openMenu("Stream recap")).getByRole("menuitem", {
        name: "Make default",
      }),
    );
    await waitFor(() =>
      expect(lastSaved().default_profile_id).toBe(created.profile_id),
    );
    expect(within(row("Stream recap")).getByText("Default")).toBeTruthy();

    fireEvent.click(
      within(openMenu("Stream recap")).getByRole("menuitem", {
        name: "Delete",
      }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Delete “Stream recap”?",
    });
    expect(within(dialog).getByText("Clips becomes the default.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(lastSaved().profiles).toHaveLength(3));
    expect(lastSaved().default_profile_id).toBe("clips");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(row("Clips")).getByText("Default")).toBeTruthy();
    expect(screen.getAllByTestId("profile-row")).toHaveLength(3);
  });

  it("asks before deleting, and Cancel keeps the profile", async () => {
    state.getProfiles.mockResolvedValue(profiles([custom("mine", "Mine")]));
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(openMenu("Mine")).getByRole("menuitem", { name: "Delete" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete “Mine”?" });
    expect(within(dialog).queryByText(/becomes the default/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row("Mine")).toBeTruthy();
    expect(state.updateProfiles).not.toHaveBeenCalled();
  });

  it("doesn't delete the built-ins", async () => {
    render(<SettingsView />);
    await profileList();

    const menu = openMenu("Clips");
    expect(
      within(menu)
        .getByRole("menuitem", { name: "Delete" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(menu).getByText("Built-in profiles can't be deleted."),
    ).toBeTruthy();
    // The default has no "Make default".
    expect(
      within(menu).queryByRole("menuitem", { name: "Make default" }),
    ).toBeNull();
  });

  it("duplicates a profile and stops at 8", async () => {
    state.getProfiles.mockResolvedValue(
      profiles(["a", "b", "c", "d"].map((id) => custom(id, `Mine ${id}`))),
    );
    render(<SettingsView />);
    await profileList();

    fireEvent.click(
      within(openMenu("Clips")).getByRole("menuitem", { name: "Duplicate" }),
    );
    await waitFor(() => expect(lastSaved().profiles).toHaveLength(8));
    expect(lastSaved().profiles[1]).toMatchObject({
      name: "Clips copy",
      builtin: false,
    });
    expect(
      screen.getByRole("region", { name: "Clips copy options" }),
    ).toBeTruthy();
    // Focus follows the copy.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(row("Clips copy")).getByRole("button", { name: /^Clips copy/ }),
      ),
    );

    // At the limit the reason is on screen, not only in a hover tip.
    const add = screen.getByRole("button", { name: "New profile" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    const note = screen.getByText("You can have up to 8 profiles.");
    expect(add.getAttribute("aria-describedby")).toBe(note.id);
    fireEvent.click(add);
    expect(screen.queryByRole("textbox", { name: "Profile name" })).toBeNull();
    const menu = openMenu("Highlights");
    expect(
      within(menu)
        .getByRole("menuitem", { name: "Duplicate" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(menu).getByText("You can have up to 8 profiles."),
    ).toBeTruthy();
  });

  it("follows what the server can render", async () => {
    state.getHealth.mockResolvedValue({
      ...HEALTH,
      schema_version: "1.2",
      captions_available: false,
      caption_styles: ["classic"],
      layouts: ["center_crop", "stacked"],
    });
    state.getProfiles.mockResolvedValue(
      profiles([custom("wide", "Wide", { layout: "fit" })], "wide"),
    );
    render(<SettingsView />);
    await profileList();

    const layouts = within(editor()).getByRole("radiogroup", {
      name: "Layout",
    });
    expect(within(layouts).getAllByRole("radio")).toHaveLength(2);
    // A layout the server no longer lists shows (and is saved) as Split facecam.
    expect(
      within(layouts)
        .getByRole("radio", { name: "Split facecam" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      within(editor())
        .getByRole("switch", { name: "Captions" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      within(editor())
        .getByRole("radiogroup", { name: "Caption style" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(editor()).getByRole("button", { name: "Why captions are off" }),
    ).toBeTruthy();
    expect(
      within(row("Wide")).getByText(
        "Clips · Split facecam · No captions · Auto",
      ),
    ).toBeTruthy();

    fireEvent.click(
      within(editor()).getByRole("button", {
        name: "Clip length: Auto (20–45s)",
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Short (15–30s)" }),
    );
    await waitFor(
      () => expect(state.updateProfiles).toHaveBeenCalled(),
      SAVE_WAIT,
    );
    expect(lastSaved().profiles[3]).toMatchObject({
      layout: "stacked",
      clip_length: "short",
    });
  });
});

describe("SettingsView: output folder", () => {
  it("shows the saved folder and the last copy", async () => {
    state.getSettings.mockResolvedValue(
      settings({
        output_folder: FOLDER,
        last_copy: {
          render_id: "exp_1",
          kind: "export",
          state: "copied",
          filename: "user_001_2026-10-12_Big-play_00-01-55.mp4",
          message: null,
          finished_at: "2026-11-26T20:00:00Z",
        },
      }),
    );
    render(<SettingsView />);

    expect(await screen.findByDisplayValue(FOLDER)).toBeTruthy();
    expect(
      screen.getByText("user_001_2026-10-12_Big-play_00-01-55.mp4"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Clear" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("saves a folder and confirms it", async () => {
    state.updateSettings.mockResolvedValue(settings({ output_folder: FOLDER }));
    render(<SettingsView />);
    await screen.findByRole("textbox", { name: "Output folder" });
    expect(
      screen.getByRole("button", { name: "Clear" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.change(folderInput(), { target: { value: `  ${FOLDER} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText(
        "Saved. New clips and highlights videos will be copied there.",
      ),
    ).toBeTruthy();
    expect(state.updateSettings).toHaveBeenCalledWith({
      output_folder: FOLDER,
    });
    expect(folderInput().value).toBe(FOLDER);
  });

  it("shows the server's reason when a folder can't be used", async () => {
    state.updateSettings.mockRejectedValue(
      new ApiRequestError(422, {
        code: "invalid_output_folder",
        message: "That path is a file, not a folder.",
        details: { reason: "not_a_directory" },
      }),
    );
    render(<SettingsView />);
    await screen.findByRole("textbox", { name: "Output folder" });

    fireEvent.change(folderInput(), { target: { value: "C:\\notes.txt" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "That path is a file, not a folder.",
    );
    expect(folderInput().getAttribute("aria-invalid")).toBe("true");
  });

  it("clears the folder", async () => {
    state.getSettings.mockResolvedValue(settings({ output_folder: FOLDER }));
    state.updateSettings.mockResolvedValue(settings());
    render(<SettingsView />);
    await screen.findByDisplayValue(FOLDER);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    expect(
      await screen.findByText("Cleared. Finished files stay in the app only."),
    ).toBeTruthy();
    expect(state.updateSettings).toHaveBeenCalledWith({ output_folder: null });
    expect(folderInput().value).toBe("");
  });

  it("reports a failed copy without hiding the field", async () => {
    state.getSettings.mockResolvedValue(
      settings({
        output_folder: FOLDER,
        last_copy: {
          render_id: "hl_1",
          kind: "highlights",
          state: "failed",
          filename: null,
          message: "The output folder is missing.",
          finished_at: "2026-11-26T20:00:00Z",
        },
      }),
    );
    render(<SettingsView />);

    expect(
      await screen.findByText(
        "The last highlights video wasn't saved to the folder. The output folder is missing.",
      ),
    ).toBeTruthy();
    expect(folderInput().value).toBe(FOLDER);
  });

  it("has a folder picker in AutoClipper's Mac window, which saves what's chosen", async () => {
    const postMessage = vi.fn().mockResolvedValueOnce(null);
    vi.stubGlobal("webkit", {
      messageHandlers: { chooseFolder: { postMessage } },
    });
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
    );
    try {
      state.updateSettings.mockResolvedValue(
        settings({ output_folder: "/Users/me/Movies/Clips" }),
      );
      render(<SettingsView />);
      const button = await screen.findByRole("button", { name: "Choose…" });
      expect(folderInput().placeholder).toContain("~/Movies");

      // Cancel changes nothing.
      fireEvent.click(button);
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(""));
      expect(state.updateSettings).not.toHaveBeenCalled();

      postMessage.mockResolvedValueOnce("/Users/me/Movies/Clips");
      fireEvent.click(button);
      expect(
        await screen.findByDisplayValue("/Users/me/Movies/Clips"),
      ).toBeTruthy();
      expect(state.updateSettings).toHaveBeenCalledWith({
        output_folder: "/Users/me/Movies/Clips",
      });
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("has only the text field anywhere else", async () => {
    render(<SettingsView />);
    await screen.findByRole("textbox", { name: "Output folder" });
    expect(screen.queryByRole("button", { name: "Choose…" })).toBeNull();
    expect(folderInput().placeholder).toContain("~/Videos");
  });

  it("turns the folder off in browser mock mode", async () => {
    state.mock = true;
    state.sample = false;
    render(<SettingsView />);
    await profileList();

    expect(folderInput().disabled).toBe(true);
    expect(
      screen.getByText(
        "Connect to the local backend to choose an output folder.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("shows only what works in sample mode: the profiles, kept in the browser, and Help", async () => {
    state.mock = true;
    state.sample = true;
    const started = vi.fn();
    window.addEventListener(SAMPLE_TOUR_EVENT, started);
    try {
      render(<SettingsView />);
      await profileList();

      expect(screen.queryByLabelText(/output folder/i)).toBeNull();
      expect(screen.queryByText(/connect to the local backend/i)).toBeNull();
      expect(screen.getByTestId("sample-profiles-note").textContent).toMatch(
        /saved in this browser only/i,
      );
      expect(screen.getByRole("heading", { name: "Help" })).toBeTruthy();
      fireEvent.click(
        screen.getByRole("button", { name: /restart the tour/i }),
      );
      expect(started).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(SAMPLE_TOUR_EVENT, started);
      state.sample = false;
    }
  });

  it("has no Restart the tour outside sample mode", async () => {
    state.mock = true;
    state.sample = false;
    render(<SettingsView />);
    await profileList();
    expect(
      screen.queryByRole("button", { name: /restart the tour/i }),
    ).toBeNull();
  });
});

describe("SettingsView: AI helper", () => {
  const KEY = "sk-test-0123456789abcdef";

  function keyInput(): HTMLInputElement {
    return screen.getByLabelText("DeepSeek API key");
  }

  it("is off by default and can't be turned on without a key", async () => {
    render(<SettingsView />);
    const region = await screen.findByRole("region", { name: "AI helper" });
    const toggle = within(region).getByRole("switch", { name: "AI helper" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(within(region).getByText(/Off by default/)).toBeTruthy();
    expect(keyInput().type).toBe("password");
  });

  it("saves a pasted key, turns it on and clears the field", async () => {
    state.updateAiHelper.mockResolvedValue(
      aiHelper({ enabled: true, key_saved: true }),
    );
    render(<SettingsView />);
    await screen.findByRole("region", { name: "AI helper" });

    fireEvent.change(keyInput(), { target: { value: ` ${KEY} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Save and turn on" }));

    expect(
      await screen.findByText("Saved. New analyses use the AI helper."),
    ).toBeTruthy();
    expect(state.updateAiHelper).toHaveBeenCalledWith({
      enabled: true,
      provider: "deepseek",
      api_key: KEY,
    });
    expect(keyInput().value).toBe("");
    expect(
      screen
        .getByRole("switch", { name: "AI helper" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("turns off without sending the key again, and removes it", async () => {
    state.getAiHelper.mockResolvedValue(
      aiHelper({ enabled: true, key_saved: true }),
    );
    state.updateAiHelper
      .mockResolvedValueOnce(aiHelper({ enabled: false, key_saved: true }))
      .mockResolvedValueOnce(aiHelper({ enabled: false, key_saved: false }));
    render(<SettingsView />);
    await screen.findByRole("region", { name: "AI helper" });

    fireEvent.click(screen.getByRole("switch", { name: "AI helper" }));
    expect(
      await screen.findByText("Saved. The AI helper is off."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(
      await screen.findByText("Key removed. The AI helper is off."),
    ).toBeTruthy();

    expect(state.updateAiHelper.mock.calls).toEqual([
      [{ enabled: false, provider: "deepseek" }],
      [{ enabled: false, provider: "deepseek", api_key: "" }],
    ]);
  });

  it("tests the typed key and shows the provider's answer", async () => {
    state.checkAiKey.mockResolvedValue({
      ok: false,
      message: "DeepSeek didn't accept the API key. Check it in Settings.",
    });
    render(<SettingsView />);
    await screen.findByRole("region", { name: "AI helper" });

    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Test key" }));

    expect(
      await screen.findByText(
        "DeepSeek didn't accept the API key. Check it in Settings.",
      ),
    ).toBeTruthy();
    expect(state.checkAiKey).toHaveBeenCalledWith({
      provider: "deepseek",
      api_key: KEY,
    });
    expect(state.updateAiHelper).not.toHaveBeenCalled();
  });

  it("is left out on a server without it", async () => {
    state.getAiHelper.mockRejectedValue(
      new ApiRequestError(404, {
        code: "not_found",
        message: "There's nothing at this address.",
        details: null,
      }),
    );
    render(<SettingsView />);
    await profileList();
    expect(screen.queryByRole("region", { name: "AI helper" })).toBeNull();
  });
});

describe("SettingsView: Twitch keys and welcome screen", () => {
  it("scrolls to and focuses #twitch-keys once the page finishes loading", async () => {
    const scrolled = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    window.history.pushState({}, "", "/settings#twitch-keys");
    onTestFinished(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
      window.history.pushState({}, "", "/");
    });

    render(<SettingsView />);
    await screen.findByRole("region", { name: "Twitch keys" });

    const section = document.getElementById("twitch-keys");
    expect(section).not.toBeNull();
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(section);
    expect(document.activeElement).toBe(section);
  });

  it("hides Twitch keys in browser mock mode and sample mode", async () => {
    state.mock = true;
    state.sample = false;
    const mockView = render(<SettingsView />);
    await profileList();
    expect(screen.queryByRole("region", { name: "Twitch keys" })).toBeNull();
    mockView.unmount();

    state.sample = true;
    onTestFinished(() => {
      state.sample = false;
    });
    render(<SettingsView />);
    await profileList();
    expect(screen.queryByRole("region", { name: "Twitch keys" })).toBeNull();
  });

  it("shows the welcome screen button only on a real pipeline server and opens it", async () => {
    const opened = vi.fn();
    window.addEventListener(ONBOARDING_OPEN_EVENT, opened);
    // lib/onboarding reads the API mode directly, so give it a real-server config too.
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:8000",
      apiMode: "http",
    };
    onTestFinished(() => {
      window.removeEventListener(ONBOARDING_OPEN_EVENT, opened);
      delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
    });

    const mockServer = render(<SettingsView />);
    await profileList();
    expect(
      screen.queryByRole("button", { name: /show the welcome screen again/i }),
    ).toBeNull();
    mockServer.unmount();

    state.getHealth.mockResolvedValue({ ...HEALTH, job_runner: "pipeline" });
    render(<SettingsView />);
    await profileList();
    fireEvent.click(
      screen.getByRole("button", { name: /show the welcome screen again/i }),
    );
    expect(opened).toHaveBeenCalledTimes(1);
  });
});

describe("SettingsView: storage", () => {
  it("shows the Storage group with its sizes and free space", async () => {
    state.getStorage.mockResolvedValue(storageUsage());
    render(<SettingsView />);

    const section = await screen.findByTestId("storage-section");
    expect(
      within(section).getByRole("heading", { name: "Storage" }),
    ).toBeTruthy();
    expect(
      within(section).getByText("Downloaded videos and audio"),
    ).toBeTruthy();
    expect(within(section).getByText("1 KB")).toBeTruthy();
    expect(within(section).getByText(/Free space on this drive:/)).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "On this page" });
    expect(
      within(nav).getByRole("link", { name: "Storage" }).getAttribute("href"),
    ).toBe("#storage");
  });

  it("opens the rest of the page while a slow disk holds the sizes up", async () => {
    let answer: (usage: ReturnType<typeof storageUsage>) => void = () => {};
    state.getStorage.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    render(<SettingsView />);

    const section = await screen.findByTestId(
      "storage-section",
      {},
      { timeout: 3000 },
    );
    await profileList();
    expect(
      within(section).getByText("Checking how much space is used…"),
    ).toBeTruthy();

    answer(storageUsage());
    expect(await screen.findByText(/Free space on this drive:/)).toBeTruthy();
  });

  it("is left out on a server without /storage", async () => {
    state.getStorage.mockRejectedValue(
      new ApiRequestError(404, {
        code: "not_found",
        message: "There's nothing at this address.",
        details: null,
      }),
    );
    render(<SettingsView />);
    await profileList();

    expect(screen.queryByTestId("storage-section")).toBeNull();
    const nav = screen.getByRole("navigation", { name: "On this page" });
    expect(within(nav).queryByRole("link", { name: "Storage" })).toBeNull();
  });

  it("shows a backend note in browser mock mode", async () => {
    state.mock = true;
    render(<SettingsView />);

    const section = await screen.findByTestId("storage-section");
    expect(
      within(section).getByText(
        "Connect to the local backend to see and free up disk space.",
      ),
    ).toBeTruthy();
    expect(
      within(section).queryByRole("button", { name: /Delete|Clear/ }),
    ).toBeNull();
  });

  it("is omitted and not fetched in sample mode", async () => {
    state.sample = true;
    render(<SettingsView />);
    await profileList();

    expect(screen.queryByTestId("storage-section")).toBeNull();
    expect(state.getStorage).not.toHaveBeenCalled();
  });
});
