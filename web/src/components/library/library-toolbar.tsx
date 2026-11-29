"use client";

import { Avatar } from "@/components/ui/avatar";
import { FilterChips, FilterTag } from "@/components/ui/filter-chips";
import { IconButton } from "@/components/ui/icon-button";
import { RefreshIcon } from "@/components/ui/icons";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedToggle } from "@/components/ui/segmented-toggle";
import {
  STATE_FILTERS,
  type LibraryLayout,
  type StateFilter,
  type StatusCounts,
} from "@/lib/library";

const LAYOUT_OPTIONS: ReadonlyArray<{ value: LibraryLayout; label: string }> = [
  { value: "channels", label: "By channel" },
  { value: "all", label: "All" },
  { value: "gallery", label: "Gallery" },
];

/**
 * The library's one toolbar row: search, status chips with counts, the channel being shown,
 * the view toggle and refresh; the number of analyses sits underneath.
 */
export function LibraryToolbar({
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
  search: string;
  onSearchChange: (value: string) => void;
  filter: StateFilter;
  counts: StatusCounts | null;
  onFilterChange: (filter: StateFilter) => void;
  channel: { name: string; avatarUrl: string | null } | null;
  onClearChannel: () => void;
  layout: LibraryLayout;
  onLayoutChange: (layout: LibraryLayout) => void;
  onRefresh: () => void;
  refreshing: boolean;
  /** "23 analyses", or null while loading. */
  summary: string | null;
}) {
  return (
    <section aria-label="Library filters" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <SearchField
          label="Search analyses"
          placeholder="Search title, channel or VOD ID"
          value={search}
          onChange={onSearchChange}
          shortcut
          className="order-1 w-full sm:w-64 lg:w-72"
        />
        <div className="order-3 flex min-w-0 flex-wrap items-center gap-1.5 sm:order-2">
          <FilterChips
            label="Filter by status"
            value={filter}
            onChange={onFilterChange}
            options={STATE_FILTERS.map((option) => ({
              ...option,
              count: counts?.[option.value],
            }))}
          />
          {channel && (
            <FilterTag
              label={channel.name}
              onRemove={onClearChannel}
              leading={
                <Avatar
                  src={channel.avatarUrl}
                  name={channel.name}
                  size="xs"
                  decorative
                />
              }
              className="motion-safe:animate-pop-in"
            />
          )}
        </div>
        <div className="order-2 ml-auto flex items-center gap-1 sm:order-3">
          <SegmentedToggle
            label="View"
            value={layout}
            onChange={onLayoutChange}
            options={LAYOUT_OPTIONS}
          />
          <IconButton label="Refresh" onClick={onRefresh}>
            <RefreshIcon
              className={refreshing ? "motion-safe:animate-spin" : undefined}
            />
          </IconButton>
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
