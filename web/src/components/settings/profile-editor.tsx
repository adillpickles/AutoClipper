"use client";

import { useId, type ReactNode } from "react";

import {
  CaptionStylePicker,
  LayoutThumbPicker,
} from "@/components/pickers/style-pickers";
import { FOCUS_RING } from "@/components/ui/button";
import {
  CaptionsIcon,
  ChevronDownIcon,
  ClockIcon,
  FilmIcon,
  LayoutIcon,
  ScissorsIcon,
} from "@/components/ui/icons";
import { InfoTip } from "@/components/ui/info-tip";
import { Menu, MenuItem } from "@/components/ui/menu";
import { StatusChip } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { CLIP_LENGTHS_S, type Profile } from "@/lib/api/types";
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

/**
 * One option: an icon, a name, an optional (i), its control on the right (a switch or a menu),
 * and anything it sets underneath (a thumbnail picker), dimmed while it doesn't apply.
 */
function OptionRow({
  icon,
  title,
  info,
  toggle,
  control,
  dimmed = false,
  children,
}: {
  icon: ReactNode;
  title: string;
  info?: ReactNode;
  toggle?: {
    checked: boolean;
    disabled?: boolean;
    onCheckedChange: (checked: boolean) => void;
  };
  control?: ReactNode;
  dimmed?: boolean;
  children?: ReactNode;
}) {
  const labelId = useId();
  return (
    <div className="flex flex-col gap-3 px-2 py-2.5">
      <div className="flex min-h-8 items-center gap-3">
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-control bg-surface-control text-ink-secondary [&_svg]:size-4"
        >
          {icon}
        </span>
        <span id={labelId} className="text-label font-medium text-ink-primary">
          {title}
        </span>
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
        {control}
      </div>
      {children && (
        <div
          inert={dimmed}
          className={`transition-opacity duration-150 sm:pl-11 ${
            dimmed ? "opacity-45" : ""
          }`}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function GroupLabel({
  level,
  children,
}: {
  level: "h3" | "h4";
  children: ReactNode;
}) {
  const Heading = level;
  return (
    <Heading className="px-2 pt-2 text-xs font-medium text-ink-tertiary">
      {children}
    </Heading>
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
      align="end"
      trigger={(props) => (
        <button
          type="button"
          {...props}
          aria-label={`Clip length: ${clipLengthLabel(value)}`}
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-pill bg-surface-control pr-2 pl-3 text-sm font-medium text-ink-primary transition-colors hover:bg-surface-elevated aria-expanded:bg-surface-elevated ${FOCUS_RING}`}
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
 * The selected profile's options: the outputs, the clips' layout, captions with their style and
 * the clip length. Layouts and caption styles are the ones this server renders (`/health`).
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
  // Under the name heading (h3) beside the list; directly under "Profiles" (h2) below a row.
  const groupLevel = header ? "h4" : "h3";
  return (
    <section
      aria-label={`${profile.name} options`}
      data-testid="profile-editor"
      className="flex flex-col"
    >
      {header && (
        <div className="flex min-w-0 items-center gap-2 px-2 pt-1.5 pb-1">
          <h3 className="truncate text-base font-semibold text-ink-primary">
            {profile.name}
          </h3>
          {isDefault && <DefaultChip />}
        </div>
      )}

      <GroupLabel level={groupLevel}>Outputs</GroupLabel>
      <OptionRow
        icon={<ScissorsIcon />}
        title="Clips"
        toggle={{
          checked: clips,
          onCheckedChange: (on) =>
            onChange({ outputs: { ...profile.outputs, clips: on } }),
        }}
      />
      <OptionRow
        icon={<FilmIcon />}
        title="Highlights video"
        info={
          <InfoTip label="About the highlights video">
            One 16:9 video that joins the top moments, to watch or share.
          </InfoTip>
        }
        toggle={{
          checked: highlights,
          onCheckedChange: (on) =>
            onChange({ outputs: { ...profile.outputs, highlights: on } }),
        }}
      />
      {!clips && !highlights && (
        <p role="status" className="px-2 pb-1 text-sm text-status-warning">
          Turn on clips or the highlights video.
        </p>
      )}

      <GroupLabel level={groupLevel}>Look</GroupLabel>
      <OptionRow icon={<LayoutIcon />} title="Layout" dimmed={!clips}>
        <LayoutThumbPicker
          // Compact: small diagrams in label-wide slots, so the editor fits beside the list.
          pictureClassName="w-12"
          layouts={capabilities.layouts}
          value={supportedLayout(profile.layout, capabilities)}
          onChange={(layout) => onChange({ layout })}
        />
      </OptionRow>
      <OptionRow
        icon={<CaptionsIcon />}
        title="Captions"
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
        <CaptionStylePicker
          compact
          styles={capabilities.captionStyles}
          value={supportedCaptionStyle(profile.caption_style, capabilities)}
          disabled={!available}
          onChange={(captionStyle) => onChange({ caption_style: captionStyle })}
        />
      </OptionRow>
      <OptionRow
        icon={<ClockIcon />}
        title="Clip length"
        control={
          <ClipLengthMenu
            value={profile.clip_length}
            onChange={(clipLength) => onChange({ clip_length: clipLength })}
          />
        }
      />
    </section>
  );
}
