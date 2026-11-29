"use client";

import type { ReactNode, Ref } from "react";

import { UnknownChannelAvatar } from "@/components/library/job-items";
import { Avatar } from "@/components/ui/avatar";
import { FilterChips, FilterTag } from "@/components/ui/filter-chips";
import { IconButton } from "@/components/ui/icon-button";
import {
  ChannelsIcon,
  GridIcon,
  ListIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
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
 * The library's toolbar: search, status chips with counts (one row that scrolls sideways when
 * it doesn't fit), the channel being shown, the view toggle (icons below 1280px) and refresh;
 * the number of analyses sits underneath.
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
  /** "23 analyses", or null while loading. */
  summary: string | null;
}) {
  // Labels on the server and in tests; icons once a narrow screen is known.
  const wide = useMediaQuery("(min-width: 1280px)", true);
  return (
    <section aria-label="Library filters" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 lg:flex-nowrap">
        <SearchField
          ref={searchRef}
          label="Search analyses"
          placeholder="Search analyses"
          value={search}
          onChange={onSearchChange}
          shortcut
          className="order-1 min-w-0 flex-1 sm:w-60 sm:flex-none"
        />
        <div className="order-2 ml-auto flex shrink-0 items-center gap-1 lg:order-3">
          <SegmentedToggle
            label="View"
            value={layout}
            onChange={onLayoutChange}
            options={LAYOUT_OPTIONS}
            iconOnly={!wide}
          />
          <IconButton label="Refresh" onClick={onRefresh}>
            <RefreshIcon
              className={refreshing ? "motion-safe:animate-spin" : undefined}
            />
          </IconButton>
        </div>
        <div className="order-3 flex w-full min-w-0 items-center gap-1.5 lg:order-2 lg:w-auto lg:flex-1">
          {/* One row of chips that scrolls sideways when it doesn't fit, instead of wrapping.
              The channel tag stays outside it, so its remove button is always in view. */}
          <div className="-mx-1 min-w-0 [scrollbar-width:none] overflow-x-auto px-1 py-1 [&::-webkit-scrollbar]:hidden">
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
      </div>
      <p
        aria-live="polite"
        className="min-h-4 text-xs text-ink-tertiary tabular-nums"
      >
        {summary}
      </p>
    </section>
  );
}
