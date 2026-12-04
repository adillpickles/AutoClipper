import type { ReactNode, SVGProps } from "react";

/**
 * The app's icons: small inline SVGs on a 24px grid, stroked in `currentColor`, so they need no
 * icon dependency and inherit text color. Decorative by default (`aria-hidden`); give the
 * control around an icon its accessible name instead. Size them with `className` (`size-4`
 * is the default).
 */
export type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

function icon(name: string, paths: ReactNode, filled = false) {
  function Icon({ className = "size-4", ...rest }: IconProps) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill={filled ? "currentColor" : "none"}
        stroke={filled ? "none" : "currentColor"}
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={`shrink-0 ${className}`}
        {...rest}
      >
        {paths}
      </svg>
    );
  }
  Icon.displayName = `${name}Icon`;
  return Icon;
}

export const HomeIcon = icon(
  "Home",
  <>
    <path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z" />
  </>,
);

/** Channels: a broadcast screen with an antenna. */
export const ChannelsIcon = icon(
  "Channels",
  <>
    <rect x="3" y="7" width="18" height="13" rx="2.5" />
    <path d="m8.5 3 3.5 4 3.5-4" />
  </>,
);

/** Library: stacked tiles. */
export const LibraryIcon = icon(
  "Library",
  <>
    <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
    <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
    <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
  </>,
);

export const SettingsIcon = icon(
  "Settings",
  <>
    <path d="M12 3.5 14 5l2.4-.3 1 2.2L19.6 8l.1 2.4L21 12l-1.3 1.6-.1 2.4-2.2 1.1-1 2.2L14 19l-2 1.5L10 19l-2.4.3-1-2.2L4.4 16l-.1-2.4L3 12l1.3-1.6.1-2.4 2.2-1.1 1-2.2L10 5z" />
    <circle cx="12" cy="12" r="3" />
  </>,
);

export const PlusIcon = icon("Plus", <path d="M12 5v14M5 12h14" />);
export const CloseIcon = icon("Close", <path d="M6 6l12 12M18 6 6 18" />);
export const CheckIcon = icon("Check", <path d="m5 12.5 4.5 4.5L19 7.5" />);
export const MenuIcon = icon("Menu", <path d="M4 7h16M4 12h16M4 17h16" />);
export const ArrowLeftIcon = icon(
  "ArrowLeft",
  <path d="M19 12H5m6-6-6 6 6 6" />,
);
export const ArrowUpIcon = icon("ArrowUp", <path d="M12 19V5m-6 6 6-6 6 6" />);
export const ArrowDownIcon = icon(
  "ArrowDown",
  <path d="M12 5v14m6-6-6 6-6-6" />,
);
export const ChevronLeftIcon = icon("ChevronLeft", <path d="m15 6-6 6 6 6" />);
export const ChevronRightIcon = icon("ChevronRight", <path d="m9 6 6 6-6 6" />);
export const ChevronDownIcon = icon("ChevronDown", <path d="m6 9 6 6 6-6" />);

/** Collapse the sidebar: a panel with an arrow pointing into it. */
export const SidebarCollapseIcon = icon(
  "SidebarCollapse",
  <>
    <path d="M4 4v16" />
    <path d="M20 12H9m5-5-5 5 5 5" />
  </>,
);

/** Expand the sidebar: the mirror of the collapse icon. */
export const SidebarExpandIcon = icon(
  "SidebarExpand",
  <>
    <path d="M20 4v16" />
    <path d="M4 12h11m-5-5 5 5-5 5" />
  </>,
);

export const SearchIcon = icon(
  "Search",
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4 4" />
  </>,
);

export const InfoIcon = icon(
  "Info",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11v5.5" />
    <path d="M12 7.6v.01" strokeWidth={2.4} />
  </>,
);

export const WarningIcon = icon(
  "Warning",
  <>
    <path d="M10.3 4.3 2.9 17.2A2 2 0 0 0 4.6 20h14.8a2 2 0 0 0 1.7-2.8L13.7 4.3a2 2 0 0 0-3.4 0z" />
    <path d="M12 9.5v4.5" />
    <path d="M12 17v.01" strokeWidth={2.4} />
  </>,
);

export const AlertCircleIcon = icon(
  "AlertCircle",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5v5.5" />
    <path d="M12 16.4v.01" strokeWidth={2.4} />
  </>,
);

export const CheckCircleIcon = icon(
  "CheckCircle",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="m8.5 12.3 2.4 2.4 4.6-4.9" />
  </>,
);

export const DownloadIcon = icon(
  "Download",
  <>
    <path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5" />
    <path d="M5 19.5h14" />
  </>,
);

export const UploadIcon = icon(
  "Upload",
  <>
    <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" />
    <path d="M5 19.5h14" />
  </>,
);

export const ShareIcon = icon(
  "Share",
  <>
    <path d="M12 15V3.5M8 7.5l4-4 4 4" />
    <path d="M7 11H6a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1" />
  </>,
);

export const CopyIcon = icon(
  "Copy",
  <>
    <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2" />
    <path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" />
  </>,
);

export const LinkIcon = icon(
  "Link",
  <>
    <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.1 1.1" />
    <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.1-1.1" />
  </>,
);

export const EditIcon = icon(
  "Edit",
  <>
    <path d="M4 20h4L19 9a2.1 2.1 0 0 0-4-4L4 16z" />
    <path d="m13.5 6.5 4 4" />
  </>,
);

export const MoreIcon = icon(
  "More",
  <>
    <circle cx="5.5" cy="12" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="18.5" cy="12" r="1.6" />
  </>,
  true,
);

export const GridIcon = icon(
  "Grid",
  <>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
  </>,
);

export const ListIcon = icon(
  "List",
  <>
    <rect x="4" y="5" width="5" height="5" rx="1.2" />
    <rect x="4" y="14" width="5" height="5" rx="1.2" />
    <path d="M12.5 7.5H20M12.5 16.5H20" />
  </>,
);

/** The whole-stream timeline: an activity curve over a baseline. */
export const TimelineIcon = icon(
  "Timeline",
  <>
    <path d="M3.5 19.5h17" />
    <path d="M4 15.5 7.5 12l3 2.5L14 7l3.5 6 2.5-2" />
  </>,
);

export const RefreshIcon = icon(
  "Refresh",
  <>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M19.5 4.5v4h-4" />
  </>,
);

export const PlayIcon = icon("Play", <path d="M8 5.5v13l10.5-6.5z" />, true);
export const PauseIcon = icon(
  "Pause",
  <>
    <rect x="6.5" y="5" width="3.8" height="14" rx="1" />
    <rect x="13.7" y="5" width="3.8" height="14" rx="1" />
  </>,
  true,
);

export const ExternalLinkIcon = icon(
  "ExternalLink",
  <>
    <path d="M14 4.5h5.5V10M19.5 4.5 11 13" />
    <path d="M17.5 14v4a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V8A1.5 1.5 0 0 1 6 6.5h4" />
  </>,
);

export const ClockIcon = icon(
  "Clock",
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>,
);

export const FileVideoIcon = icon(
  "FileVideo",
  <>
    <path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z" />
    <path d="M14 3.5V8h4.5" />
    <path d="m10.5 11.5 4 2.5-4 2.5z" />
  </>,
);

export const TrashIcon = icon(
  "Trash",
  <>
    <path d="M4.5 7h15M9.5 7V4.5h5V7" />
    <path d="M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.5h6.4a1.5 1.5 0 0 0 1.5-1.5l.8-12" />
  </>,
);

export const ScissorsIcon = icon(
  "Scissors",
  <>
    <circle cx="6.5" cy="6.5" r="2.5" />
    <circle cx="6.5" cy="17.5" r="2.5" />
    <path d="M8.6 8 20 18M8.6 16 20 6" />
  </>,
);

export const CaptionsIcon = icon(
  "Captions",
  <>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="M10.5 10.2a2.2 2.2 0 1 0 0 3.6M17 10.2a2.2 2.2 0 1 0 0 3.6" />
  </>,
);

export const LayoutIcon = icon(
  "Layout",
  <>
    <rect x="7" y="3" width="10" height="18" rx="2" />
    <path d="M7 12.5h10" />
  </>,
);

export const FilmIcon = icon(
  "Film",
  <>
    <rect x="3.5" y="4" width="17" height="16" rx="2" />
    <path d="M7.5 4v16M16.5 4v16M3.5 9h4M3.5 15h4M16.5 9h4M16.5 15h4" />
  </>,
);

export const SparkIcon = icon(
  "Spark",
  <path d="M12 3.5c.6 3.9 2.6 5.9 6.5 6.5-3.9.6-5.9 2.6-6.5 6.5-.6-3.9-2.6-5.9-6.5-6.5 3.9-.6 5.9-2.6 6.5-6.5z" />,
);

export const ToolIcon = icon(
  "Tool",
  <path d="M14.5 5.5a4 4 0 0 0 5 5l-9 9a2.1 2.1 0 0 1-3-3l9-9a4 4 0 0 0-2-2z" />,
);

/**
 * The AutoClipper mark: three chat bars, the middle one peaking, on a violet tile. Shared with
 * the landing page.
 */
export function BrandMark({ className = "size-7" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      <rect width="32" height="32" rx="8" fill="var(--accent)" />
      <rect
        x="7"
        y="15"
        width="4"
        height="10"
        rx="2"
        fill="var(--surface-canvas)"
        opacity=".55"
      />
      <rect
        x="14"
        y="7"
        width="4"
        height="18"
        rx="2"
        fill="var(--surface-canvas)"
      />
      <rect
        x="21"
        y="12"
        width="4"
        height="13"
        rx="2"
        fill="var(--surface-canvas)"
        opacity=".55"
      />
    </svg>
  );
}
