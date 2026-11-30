"use client";

// The filmstrip lane (#272): frame thumbnails from the timeline endpoint's sprite (contract
// § 6.8), each tile drawn from the one image with `background-position` and placed by the time
// of the frame it shows. Placeholder tiles while it's `preparing`; when it's unavailable the
// lane stays dark and the timeline says why under the lanes.

import type { Filmstrip } from "@/lib/api/types";

import { filmstripSlots, type View } from "./geometry";

/** 16:9 until the sprite says otherwise (§ 6.8: `preparing` tiles assume it). */
const DEFAULT_ASPECT = 16 / 9;

export function FilmstripLane({
  filmstrip,
  spriteUrl,
  view,
  width,
  height,
}: {
  /** Null while the timeline loads. */
  filmstrip: Filmstrip | null;
  /** The sprite's resolved URL once `ready`. */
  spriteUrl: string | null;
  view: View;
  width: number;
  height: number;
}) {
  const aspect =
    filmstrip?.tile_width && filmstrip.tile_height
      ? filmstrip.tile_width / filmstrip.tile_height
      : DEFAULT_ASPECT;
  const copyWidth = height * aspect;
  const ready = filmstrip?.status === "ready" && spriteUrl !== null;
  const preparing =
    filmstrip === null ||
    filmstrip.status === "preparing" ||
    (filmstrip.status === "ready" && !spriteUrl);
  const slots =
    filmstrip && filmstrip.status !== "unavailable"
      ? filmstripSlots(filmstrip.frame_times_s, view, copyWidth)
      : [];
  const count = filmstrip?.frame_count || slots.length;

  return (
    <div
      data-testid="timeline-filmstrip"
      data-status={filmstrip?.status ?? "loading"}
      className="relative overflow-clip rounded-control bg-surface-media"
      style={{ width, height }}
    >
      {ready
        ? slots.map((slot) => (
            <div
              key={slot.index}
              className="absolute inset-y-0 overflow-hidden"
              style={{ left: slot.left, width: slot.width }}
            >
              {slot.copies.map((offset) => (
                <div
                  key={offset}
                  className="absolute inset-y-0"
                  style={{
                    left: offset,
                    width: copyWidth,
                    backgroundImage: `url(${JSON.stringify(spriteUrl)})`,
                    backgroundSize: `${count * copyWidth}px ${height}px`,
                    backgroundPosition: `${-slot.index * copyWidth}px 0`,
                    backgroundRepeat: "no-repeat",
                  }}
                />
              ))}
            </div>
          ))
        : null}
      {preparing && !ready ? (
        <div
          data-testid="filmstrip-placeholders"
          aria-hidden="true"
          className="absolute inset-0 motion-safe:animate-pulse"
        >
          {(slots.length > 0
            ? slots
            : [{ index: 0, left: 0, width, copies: [] }]
          ).map((slot) => (
            <div
              key={slot.index}
              className="absolute inset-y-0 border-r border-surface-media bg-surface-control"
              style={{ left: slot.left, width: slot.width }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
