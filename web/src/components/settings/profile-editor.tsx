"use client";

import { useId, type ReactNode } from "react";

import {
  CaptionStylePicker,
  LayoutThumbPicker,
} from "@/components/pickers/style-pickers";
import { CaptionOptionsControl } from "@/components/pickers/caption-options";
import { LAYOUT_EXAMPLE_FRAME_SRC } from "@/components/pickers/style-thumbs";
import { FOCUS_RING } from "@/components/ui/button";
import {
  CaptionsIcon,
  ChevronDownIcon,
  ClockIcon,
  FileVideoIcon,
  FilmIcon,
  LayoutIcon,
  ScissorsIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Menu, MenuItem } from "@/components/ui/menu";
import { StatusChip } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { CLIP_LENGTHS_S, type Profile } from "@/lib/api/types";
import { normalizedCaptionOptions } from "@/lib/automatic-outputs";
import {
  CLIP_LENGTH_ORDER,
  clipLengthLabel,
  clipLengthName,
  supportedCaptionStyle,
  supportedLayout,
  type ServerCapabilities,
} from "@/lib/profiles";

export type ProfileChange = Partial<Omit<Profile, "profile_id" | "builtin">>;

/** The quiet "Default" chip on the default profile. */
export function DefaultChip() {
  return (
    <StatusChip status="neutral" dot={false}>
      Default
    </StatusChip>
  );
}

function SettingIcon({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-control bg-surface-control text-ink-secondary [&_svg]:size-4"
    >
      {children}
    </span>
  );
}

/**
 * One setting: its name (an icon, the name, an optional (i) and switch) and what it sets. In a
 * wide editor the name sits in a column on the left and the controls beside it; in a narrow one
 * (a phone) the controls go under the name. Settings are divided by a hairline, not boxed.
 */
function SettingRow({
  icon,
  title,
  titleLevel,
  info,
  toggle,
  dimmed = false,
  aside,
  children,
}: {
  icon: ReactNode;
  title: string;
  titleLevel: "h3" | "h4";
  info?: ReactNode;
  toggle?: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (checked: boolean) => void;
  };
  /** The controls don't apply right now (captions off): faded and out of the tab order. */
  dimmed?: boolean;
  /** Something under the name in a wide editor's left column (the layouts' example frame). */
  aside?: ReactNode;
  children?: ReactNode;
}) {
  const labelId = useId();
  const Heading = titleLevel;
  return (
    <div className="grid grid-cols-1 gap-3 border-t border-border-subtle py-5 first:border-t-0 first:pt-1 @2xl:grid-cols-[11rem_minmax(0,1fr)] @2xl:gap-8">
      <div className="flex flex-col gap-4 self-start">
        <div className="flex min-h-8 items-center gap-2.5">
          <SettingIcon>{icon}</SettingIcon>
          <Heading
            id={labelId}
            className="text-label font-medium text-ink-primary"
          >
            {title}
          </Heading>
          {info}
          <span className="flex-1" />
          {toggle && (
            <Switch
              checked={toggle.checked}
              disabled={toggle.disabled}
              onCheckedChange={toggle.onCheckedChange}
              aria-labelledby={labelId}
            />
          )}
        </div>
        {aside}
      </div>
      {children && (
        <div
          inert={dimmed}
          className={`min-w-0 transition-opacity duration-150 ${
            dimmed ? "opacity-45" : ""
          }`}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** An output with its switch: "✂ Clips ●", side by side with the other output. */
function OutputSwitch({
  icon,
  title,
  info,
  checked,
  onCheckedChange,
}: {
  icon: ReactNode;
  title: string;
  info?: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-h-8 items-center gap-2.5">
      <span
        aria-hidden="true"
        className={`flex size-8 shrink-0 items-center justify-center rounded-control transition-colors [&_svg]:size-4 ${
          checked
            ? "bg-accent-soft text-accent-soft-ink"
            : "bg-surface-control text-ink-tertiary"
        }`}
      >
        {icon}
      </span>
      <span id={labelId} className="text-label text-ink-primary">
        {title}
      </span>
      {info}
      <Switch
        checked={checked}
        onCheckedChange={onCheckedChange}
        aria-labelledby={labelId}
        className="ml-auto @2xl:ml-2"
      />
    </div>
  );
}

/** "Auto 20–45s ▾", opening the four clip lengths. */
function ClipLengthMenu({
  value,
  onChange,
}: {
  value: Profile["clip_length"];
  onChange: (value: Profile["clip_length"]) => void;
}) {
  const [low, high] = CLIP_LENGTHS_S[value];
  return (
    <Menu
      label="Clip length"
      align="start"
      trigger={(props) => (
        <button
          type="button"
          {...props}
          aria-label={`Clip length: ${clipLengthLabel(value)}`}
          className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-pill bg-surface-control pr-2.5 pl-3.5 text-sm font-medium text-ink-primary transition-colors hover:bg-surface-elevated aria-expanded:bg-surface-elevated ${FOCUS_RING}`}
        >
          {clipLengthName(value)}
          <span className="font-normal text-ink-secondary tabular-nums">
            {low}–{high}s
          </span>
          <ChevronDownIcon className="size-3.5 text-ink-secondary" />
        </button>
      )}
    >
      {CLIP_LENGTH_ORDER.map((length) => (
        <MenuItem
          key={length}
          checked={length === value}
          onSelect={() => onChange(length)}
        >
          {clipLengthLabel(length)}
        </MenuItem>
      ))}
    </Menu>
  );
}

/**
 * The 16:9 example frame the layout pictures are made from, under the setting's name in a wide
 * editor, so it's plain that each picture is the same moment in another layout.
 */
function ExampleFrame() {
  return (
    <figure className="hidden w-full flex-col gap-2 @2xl:flex">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={LAYOUT_EXAMPLE_FRAME_SRC}
        // Described like the pictures beside it are named: what's in it, for a screen reader.
        alt="A drawn example of a game stream, with the streamer's facecam in the bottom-left corner"
        draggable={false}
        decoding="async"
        className="aspect-video w-full rounded-control bg-black object-cover"
      />
      <figcaption className="text-xs text-pretty text-ink-tertiary">
        Example frame, shown in each layout
      </figcaption>
    </figure>
  );
}

/**
 * The selected profile's options: the outputs, the clips' layout, captions with their style,
 * colours and placement, and the clip length. Layouts and caption styles are the ones this server renders (`/health`).
 */
export function ProfileEditor({
  profile,
  capabilities,
  isDefault,
  header,
  onChange,
}: {
  profile: Profile;
  capabilities: ServerCapabilities;
  isDefault: boolean;
  /** Show the profile's name on top (beside the list; under a row the row names it). */
  header: boolean;
  onChange: (change: ProfileChange) => void;
}) {
  const { clips, highlights } = profile.outputs;
  const available = capabilities.captionsAvailable;
  const captions = available && profile.captions !== false;
  const layout = supportedLayout(profile.layout, capabilities);
  const captionStyle = supportedCaptionStyle(
    profile.caption_style,
    capabilities,
  );
  const captionOptions = normalizedCaptionOptions(profile.caption_options);
  // Under the name heading (h3) beside the list; directly under "Profiles" (h2) below a row.
  const titleLevel = header ? "h4" : "h3";
  return (
    <section
      aria-label={`${profile.name} options`}
      data-testid="profile-editor"
      className="@container flex flex-col"
    >
      {header && (
        <div className="flex min-w-0 items-center gap-2.5 pb-4">
          <h3 className="truncate text-title font-semibold text-ink-primary">
            {profile.name}
          </h3>
          {isDefault && <DefaultChip />}
        </div>
      )}

      <SettingRow
        icon={<FileVideoIcon />}
        title="Outputs"
        titleLevel={titleLevel}
      >
        <div className="flex flex-col gap-3 @2xl:flex-row @2xl:items-center @2xl:gap-10">
          <OutputSwitch
            icon={<ScissorsIcon />}
            title="Clips"
            checked={clips}
            onCheckedChange={(on) =>
              onChange({ outputs: { ...profile.outputs, clips: on } })
            }
          />
          <OutputSwitch
            icon={<FilmIcon />}
            title="Highlights video"
            info={
              <InfoTip label="About the highlights video">
                One 16:9 video that joins the top moments, to watch or share.
              </InfoTip>
            }
            checked={highlights}
            onCheckedChange={(on) =>
              onChange({ outputs: { ...profile.outputs, highlights: on } })
            }
          />
        </div>
        {!clips && !highlights && (
          <p role="status" className="pt-3 text-sm text-status-warning">
            Turn on clips or the highlights video.
          </p>
        )}
      </SettingRow>

      <SettingRow
        icon={<LayoutIcon />}
        title="Layout"
        titleLevel={titleLevel}
        dimmed={!clips}
        aside={<ExampleFrame />}
      >
        <LayoutThumbPicker
          layout="grid"
          columns={4}
          describe="auto"
          className="max-w-[40rem]"
          layouts={capabilities.layouts}
          value={layout}
          onChange={(next) => onChange({ layout: next })}
        />
      </SettingRow>

      <SettingRow
        icon={<CaptionsIcon />}
        title="Captions"
        titleLevel={titleLevel}
        info={
          !available && (
            <InfoTip label="Why captions are off">
              This server can&apos;t burn in captions. Install the captions
              extra (uv sync --extra captions) and restart it to turn them on.
            </InfoTip>
          )
        }
        toggle={{
          checked: captions,
          disabled: !available,
          onCheckedChange: (on) => onChange({ captions: on }),
        }}
        // Turned off here; when the server can't caption, the picker is disabled instead.
        dimmed={available && !captions}
      >
        <div className="flex flex-col gap-5">
          <CaptionStylePicker
            aspect="4/3"
            thumbClassName="w-24 @2xl:w-28"
            styles={capabilities.captionStyles}
            value={captionStyle}
            captionOptions={captionOptions}
            disabled={!available}
            onChange={(next) => onChange({ caption_style: next })}
          />
          {/* Colours and placement, saved with the profile (§ 6.6a); the preview shows the
              profile's own layout. */}
          <CaptionOptionsControl
            style={captionStyle}
            value={captionOptions}
            onChange={(next) => onChange({ caption_options: next })}
            layout={profile.outputs.clips ? layout : null}
            disabled={!available}
            unsupported={!capabilities.captionOptions}
            className="max-w-[40rem]"
          />
        </div>
      </SettingRow>

      <SettingRow
        icon={<ClockIcon />}
        title="Clip length"
        titleLevel={titleLevel}
      >
        <ClipLengthMenu
          value={profile.clip_length}
          onChange={(clipLength) => onChange({ clip_length: clipLength })}
        />
      </SettingRow>
    </section>
  );
}
