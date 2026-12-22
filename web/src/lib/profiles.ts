// Profiles: saved sets of job options the start and setup pages apply in one click (contract
// § 9.10, #259). Loading, the built-in fallback, labels and the rules that turn a profile into
// the options a server can honour, and saving (settings, #270). Shared by the start page, the
// setup page and settings.

import { getApiClient } from "@/lib/api/client";
import type {
  CaptionStyle,
  ClipLength,
  Health,
  Layout,
  OpenCaptionStyle,
  OpenLayout,
  Profile,
  ProfileSettings,
} from "@/lib/api/types";
import { CLIP_LENGTHS_S } from "@/lib/api/types";

/** The three built-ins a fresh library has (§ 9.10), used when the server can't be asked. */
export const BUILTIN_PROFILES: readonly Profile[] = [
  {
    profile_id: "clips",
    name: "Clips",
    builtin: true,
    outputs: { clips: true, highlights: false },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
  {
    profile_id: "clips_highlights",
    name: "Clips + highlights",
    builtin: true,
    outputs: { clips: true, highlights: true },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
  {
    profile_id: "highlights",
    name: "Highlights",
    builtin: true,
    outputs: { clips: false, highlights: true },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    clip_length: "auto",
  },
];

/** What a fresh library returns from `GET /profiles`. */
export const DEFAULT_PROFILE_SETTINGS: ProfileSettings = {
  profiles: [...BUILTIN_PROFILES],
  default_profile_id: "clips",
};

/** The last `saveProfiles` call while it's in flight; settled either way, never rejects. */
let pendingSave: Promise<void> | null = null;

/**
 * Save the whole profile list (`PUT /profiles`, § 9.10) and return what the server kept. A
 * `loadProfiles` that starts while this is in flight waits for it, so a page opened right after
 * an edit in Settings (the start page's presets, the setup page's menu) shows the edit.
 */
export function saveProfiles(
  settings: ProfileSettings,
): Promise<ProfileSettings> {
  const save = getApiClient().updateProfiles(settings);
  const settled = save.then(
    () => undefined,
    () => undefined,
  );
  pendingSave = settled;
  void settled.then(() => {
    if (pendingSave === settled) pendingSave = null;
  });
  return save;
}

/**
 * Settles once no `saveProfiles` call is in flight. It keeps waiting while saves chain: the
 * settings auto-saver sends the next save as soon as the previous one settles, before a waiting
 * load resumes, so waiting for one save would read the list between the two.
 */
export async function profileSavesSettled(): Promise<void> {
  while (pendingSave) await pendingSave;
}

/**
 * The saved profiles, or the built-ins when the server is older than 1.2 or unreachable (the
 * pages still work with the defaults; a real failure shows up where the user acts).
 */
export async function loadProfiles(): Promise<ProfileSettings> {
  await profileSavesSettled();
  try {
    const settings = await getApiClient().getProfiles();
    return Array.isArray(settings?.profiles) && settings.profiles.length > 0
      ? settings
      : DEFAULT_PROFILE_SETTINGS;
  } catch {
    return DEFAULT_PROFILE_SETTINGS;
  }
}

/** The profile with `id`, else the default one, else the first. */
export function pickProfile(
  settings: ProfileSettings,
  id: string | null | undefined,
): Profile {
  const byId = (wanted: string | null | undefined) =>
    wanted ? settings.profiles.find((p) => p.profile_id === wanted) : undefined;
  return (
    byId(id) ??
    byId(settings.default_profile_id) ??
    settings.profiles[0] ??
    BUILTIN_PROFILES[0]
  );
}

// --- Labels ---------------------------------------------------------------------------------

/** The layouts the setup page offers, in picker order (§ 6.1). */
export const SETUP_LAYOUTS = [
  "stacked",
  "center_crop",
  "fit",
  "screenshare",
] as const satisfies readonly Layout[];

export type SetupLayout = (typeof SETUP_LAYOUTS)[number];

/** Each layout's name in the app; the API values (`center_crop`, `fit`, …) stay as they are. */
export const LAYOUT_LABELS: Readonly<Record<Layout, string>> = {
  stacked: "Split facecam",
  center_crop: "Fill",
  fit: "Full frame",
  screenshare: "Screen share",
  configured_region: "Custom region",
};

/** One short line on what each layout makes, shown with its preview in the layout pickers. */
export const LAYOUT_DESCRIPTIONS: Readonly<Record<SetupLayout, string>> = {
  stacked: "Facecam on top, content below",
  center_crop: "Zooms into the middle to fill the screen",
  fit: "The whole stream on a blurred backdrop",
  screenshare: "The whole stream on top, a big facecam below",
};

export const CAPTION_STYLE_LABELS: Readonly<Record<CaptionStyle, string>> = {
  classic: "Classic",
  bold: "Bold",
  karaoke: "Karaoke",
  boxed: "Boxed",
  minimal: "Minimal",
};

export const CLIP_LENGTH_ORDER: readonly ClipLength[] = [
  "auto",
  "short",
  "medium",
  "long",
];

const CLIP_LENGTH_NAMES: Readonly<Record<ClipLength, string>> = {
  auto: "Auto",
  short: "Short",
  medium: "Medium",
  long: "Long",
};

/** "Auto", "Short", … */
export function clipLengthName(length: ClipLength): string {
  return CLIP_LENGTH_NAMES[length];
}

/** "Auto (20–45s)". */
export function clipLengthLabel(length: ClipLength): string {
  const [low, high] = CLIP_LENGTHS_S[length];
  return `${CLIP_LENGTH_NAMES[length]} (${low}–${high}s)`;
}

/** The profile's outputs in words: "Clips", "Clips + highlights", "Highlights", "Nothing". */
export function outputsLabel(outputs: Profile["outputs"]): string {
  if (outputs.clips && outputs.highlights) return "Clips + highlights";
  if (outputs.clips) return "Clips";
  if (outputs.highlights) return "Highlights";
  return "Nothing";
}

// --- What the server supports ---------------------------------------------------------------

/** What the connected server can do, from `GET /health` (§ 9.5). */
export interface ServerCapabilities {
  captionsAvailable: boolean;
  captionStyles: readonly CaptionStyle[];
  layouts: readonly SetupLayout[];
  /**
   * Whether the server's renders apply caption colours and placement (`Health.caption_options`,
   * § 6.6a). An older server omits it: it stores them but renders the style's own look.
   */
  captionOptions: boolean;
}

const KNOWN_STYLES = new Set<string>(Object.keys(CAPTION_STYLE_LABELS));

/**
 * Captions, caption styles, layouts and caption options the server takes (`Health.caption_styles`,
 * `Health.layouts` and `Health.caption_options`, § 9.5); a job asking for anything else is refused. A server older than 1.2
 * lists neither: it renders classic captions and the stacked and center-crop layouts. Names
 * this client doesn't know are left out. Without health (unreachable), assume an older server.
 */
export function serverCapabilities(
  health: Health | null | undefined,
): ServerCapabilities {
  const styles = (health?.caption_styles ?? ["classic"]).filter(
    (style): style is CaptionStyle => KNOWN_STYLES.has(style),
  );
  const listed = health?.layouts ?? ["stacked", "center_crop"];
  const layouts = SETUP_LAYOUTS.filter((layout) => listed.includes(layout));
  return {
    captionsAvailable: health?.captions_available ?? true,
    captionStyles: styles.length > 0 ? styles : ["classic"],
    layouts: layouts.length > 0 ? layouts : ["center_crop"],
    captionOptions: health?.caption_options === true,
  };
}

/** The profile's caption style if the server renders it, else classic (§ 9.10). */
export function supportedCaptionStyle(
  style: OpenCaptionStyle | null,
  capabilities: ServerCapabilities,
): CaptionStyle {
  const offered = capabilities.captionStyles as readonly string[];
  return style && offered.includes(style) ? (style as CaptionStyle) : "classic";
}

/**
 * The profile's layout if the setup page offers it on this server, else Split facecam (or the
 * first layout offered, if the server doesn't list that).
 */
export function supportedLayout(
  layout: OpenLayout | null,
  capabilities: ServerCapabilities,
): SetupLayout {
  const offered = capabilities.layouts as readonly string[];
  if (layout && offered.includes(layout)) return layout as SetupLayout;
  return capabilities.layouts.includes("stacked")
    ? "stacked"
    : (capabilities.layouts[0] ?? "stacked");
}

/**
 * The profile as the server will take it back: a layout or caption style it no longer lists is
 * replaced the way the setup page shows it (a `PUT /profiles` refuses the whole list otherwise,
 * § 9.10). Null (the server's default) stays null.
 */
export function profileForServer(
  profile: Profile,
  capabilities: ServerCapabilities,
): Profile {
  return {
    ...profile,
    layout:
      profile.layout === null
        ? null
        : supportedLayout(profile.layout, capabilities),
    caption_style:
      profile.caption_style === null
        ? null
        : supportedCaptionStyle(profile.caption_style, capabilities),
  };
}

/**
 * One line about what the profile makes, as this server would make it: "Clips + highlights ·
 * Split facecam · Bold captions · Auto", ending with the clip length. The layout is left out
 * when it makes no clips, and the outputs when the profile is named after them (the built-in
 * "Clips" would read "Clips · Clips · …"). Kept short so a settings row fits it on one line.
 */
export function profileSummary(
  profile: Profile,
  capabilities: ServerCapabilities,
): string {
  const outputs = outputsLabel(profile.outputs);
  const parts = profile.name.trim() === outputs ? [] : [outputs];
  if (profile.outputs.clips) {
    parts.push(LAYOUT_LABELS[supportedLayout(profile.layout, capabilities)]);
  }
  parts.push(
    profile.captions === false || !capabilities.captionsAvailable
      ? "No captions"
      : `${CAPTION_STYLE_LABELS[supportedCaptionStyle(profile.caption_style, capabilities)]} captions`,
  );
  parts.push(clipLengthName(profile.clip_length));
  return parts.join(" · ");
}
