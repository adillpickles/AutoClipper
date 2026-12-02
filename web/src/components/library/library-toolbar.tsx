"use client";

import type { ReactNode, Ref } from "react";

import { UnknownChannelAvatar } from "@/components/library/job-items";
import { SelectIcon } from "@/components/library/selection-bar";
import { Avatar } from "@/components/ui/avatar";
import { FilterChips, FilterTag } from "@/components/ui/filter-chips";
import { IconButton } from "@/components/ui/icon-button";
import {
  ChannelsIcon,
  GridIcon,
  ListIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { FOCUS_RING } from "@/components/ui/button";
import { useEdgeFade } from "@/components/ui/edge-fade";
import { handleRovingKey } from "@/components/ui/roving";
import { SearchField } from "@/components/ui/search-field";
import { Tooltip } from "@/components/ui/tooltip";
import {
  STATE_FILTERS,
  type LibraryLayout,
  type StateFilter,
  type StatusCounts,
} from "@/lib/library";
import { useMediaQuery } from "@/lib/use-media-query";

const LAYOUT_OPTIONS: ReadonlyArray<{
  value: LibraryLayout;
  label: string;
  icon: ReactNode;
}> = [
  { value: "channels", label: "By channel", icon: <ChannelsIcon /> },
  { value: "all", label: "All", icon: <ListIcon /> },
  { value: "gallery", label: "Gallery", icon: <GridIcon /> },
];

/** The channel the jobs are narrowed to, for its removable tag. */
export interface ToolbarChannel {
  name: string;
  avatarUrl: string | null;
  /** Jobs without a known channel: a file icon instead of initials. */
  unknown?: boolean;
}

/**
 * The view switcher: By channel · All · Gallery, a radio group (one Tab stop, arrows move and
 * select). Below 1280px the labels are hidden by CSS, so the server and the browser draw the
 * same thing and nothing shifts once the page hydrates; each label stays the segment's name,
 * and a tooltip shows it while it's hidden.
 */
function ViewToggle({
  value,
  onChange,
}: {
  value: LibraryLayout;
  onChange: (layout: LibraryLayout) => void;
}) {
  // Only whether the tooltips are on; the layout never depends on it.
  const wide = useMediaQuery("(min-width: 1280px)", true);
  const values = LAYOUT_OPTIONS.map((option) => option.value);
  return (
    <div
      role="radiogroup"
      aria-label="View"
      onKeyDown={(event) => handleRovingKey(event, values, value, onChange)}
      className="inline-flex shrink-0 items-center gap-0.5 rounded-pill bg-surface-control p-0.5"
    >
      {LAYOUT_OPTIONS.map((option) => {
        const selected = option.value === value;
        return (
          <Tooltip key={option.value} content={option.label} disabled={wide}>
            <button
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(option.value)}
              className={`inline-flex h-8 w-9 items-center justify-center gap-1.5 rounded-pill text-sm font-medium transition-colors duration-150 xl:w-auto xl:px-3 ${
                selected
                  ? "bg-surface-elevated text-ink-primary"
                  : "text-ink-secondary hover:text-ink-primary"
              } ${FOCUS_RING}`}
            >
              {option.icon}
              <span className="max-xl:sr-only">{option.label}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * The library's toolbar, in reading order at every width: search, status chips with counts (one
 * row that scrolls sideways when it doesn't fit, fading at the edge that has more), the channel
 * being shown, then the view toggle (icons below 1280px), Select and refresh. The chips already
 * count the analyses, so the summary ("2 channels · 11 analyses") is only announced to screen
 * readers. On a phone the search, the chips and the view controls take a row each.
 */
export function LibraryToolbar({
  searchRef,
  search,
  onSearchChange,
  filter,
  counts,
  onFilterChange,
  channel,
  onClearChannel,
  layout,
  onLayoutChange,
  onRefresh,
  refreshing,
  selectMode,
  onSelectModeChange,
  summary,
}: {
  searchRef?: Ref<HTMLInputElement>;
  search: string;
  onSearchChange: (value: string) => void;
  filter: StateFilter;
  counts: StatusCounts | null;
  onFilterChange: (filter: StateFilter) => void;
  channel: ToolbarChannel | null;
  onClearChannel: () => void;
  layout: LibraryLayout;
  onLayoutChange: (layout: LibraryLayout) => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** Checkboxes on the analyses, to delete several at once. */
  selectMode: boolean;
  onSelectModeChange: (on: boolean) => void;
  /** "23 analyses", or null while loading. */
  summary: string | null;
}) {
  const [chipsRef, chipsFade] = useEdgeFade<HTMLDivElement>();
  return (
    <section aria-label="Library filters" className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:flex-nowrap">
        <SearchField
          ref={searchRef}
          label="Search analyses"
          placeholder="Search analyses"
          value={search}
          onChange={onSearchChange}
          shortcut
          className="w-full min-w-0 sm:w-60 sm:flex-none"
        />
        {/* On a phone the chips take a row of their own, so most of them show (the rest scroll
            in, with the fade as the hint); the view controls follow on the next row. */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 max-sm:basis-full">
          {/* One row of chips that scrolls sideways when it doesn't fit, instead of wrapping,
              with a fade at the edge that has more. The channel tag stays outside it, so its
              remove button is always in view. */}
          <div
            ref={chipsRef}
            style={chipsFade}
            data-testid="library-chips"
            className="-mx-1 min-w-0 [scrollbar-width:none] overflow-x-auto px-1 py-1 [&::-webkit-scrollbar]:hidden"
          >
            <FilterChips
              label="Filter by status"
              value={filter}
              onChange={onFilterChange}
              options={STATE_FILTERS.map((option) => ({
                ...option,
                count: counts ? counts[option.value] : null,
              }))}
              className="w-max flex-nowrap!"
            />
          </div>
          {channel && (
            <FilterTag
              label={channel.name}
              onRemove={onClearChannel}
              leading={
                channel.unknown ? (
                  <UnknownChannelAvatar size="xs" />
                ) : (
                  <Avatar
                    src={channel.avatarUrl}
                    name={channel.name}
                    size="xs"
                    decorative
                  />
                )
              }
              className="shrink-0 motion-safe:animate-pop-in"
            />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <ViewToggle value={layout} onChange={onLayoutChange} />
          <IconButton
            label="Select"
            aria-pressed={selectMode}
            onClick={() => onSelectModeChange(!selectMode)}
          >
            <SelectIcon />
          </IconButton>
          <IconButton label="Refresh" onClick={onRefresh}>
            <RefreshIcon
              className={refreshing ? "motion-safe:animate-spin" : undefined}
            />
          </IconButton>
        </div>
      </div>
      <p aria-live="polite" className="sr-only">
        {summary}
      </p>
    </section>
  );
}
