"use client";

import { useEffect, useState } from "react";

import { Avatar } from "@/components/ui/avatar";
import { MediaChip, MediaTile } from "@/components/ui/media-tile";

import { enter } from "./step-frame";

/** After the step has come in, and for long enough to get to the screen. */
const START_MS = 1800;
const STAY_MS = 1000;

/** A plain gray JPEG, like the pictures to come. */
const PICTURE =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACD4+ST5JVVVVVVVVZF1kaGhoZGRkZGhoaHBwcIODg3BwcGhocHB8fIODj5OPh4eDh5OTm5uburqystnZ4P/////EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAAAhABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAkAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJGAsf/Z";

/**
 * Draws a streamer's picture and streams once, too faint to see, while the step before them
 * stands still. A graphics card builds what it needs for a new kind of picture the first time it
 * draws one, which stops everything on screen for a moment; the real ones then come in smoothly.
 * The setup page does the same (packaging/setup.html).
 */
export function Rehearsal() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const start = window.setTimeout(() => setOn(true), START_MS);
    const stop = window.setTimeout(() => setOn(false), START_MS + STAY_MS);
    return () => {
      window.clearTimeout(start);
      window.clearTimeout(stop);
    };
  }, []);
  if (!on) return null;
  const tile = enter(0);
  return (
    <div
      aria-hidden="true"
      inert
      className="pointer-events-none absolute inset-x-0 top-(--window-top) flex justify-center gap-4 opacity-[0.001]"
    >
      <div className={tile.className} style={tile.style}>
        <Avatar src={PICTURE} name="A" decorative size="hero" />
      </div>
      <div className={`w-52 ${tile.className}`} style={tile.style}>
        <MediaTile
          src={PICTURE}
          title="A"
          meta="A"
          overlays={{ bottomRight: <MediaChip>0:00</MediaChip> }}
        />
      </div>
    </div>
  );
}
