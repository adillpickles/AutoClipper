"use client";

import {
  useCallback,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";

import { CaptionSample } from "@/components/pickers/style-samples";
import type {
  CaptionLine,
  CaptionOptions,
  CaptionStyle,
  CropPathPoint,
  FramedPart,
  Rect,
} from "@/lib/api/types";
import {
  cropOnPath,
  DEFAULT_FACECAM_FRACTION,
  facecamPaneAspect,
  fitToWidthFraction,
  mainPaneAspect,
  paneVideoPlacement,
  screenshareTopFraction,
  sourceAspect,
  toRatio,
  type SourceSize,
} from "@/lib/crop";
import type { SetupLayout } from "@/lib/profiles";

import { FollowerVideo } from "./follower-video";
import { LiveCaption, SAMPLE_CAPTION_WORDS } from "./live-caption";
import { useLivePart, useLiveTime } from "./timeline/live-time";

const FULL_FRAME: Rect = { x: 0, y: 0, w: 1, h: 1 };

/** A pane's place in the 9:16 frame: its top edge and height, as shares of the height. */
interface Pane {
  top: number;
  height: number;
}

function paneStyle(pane: Pane): CSSProperties {
  return {
    left: 0,
    right: 0,
    top: `${pane.top * 100}%`,
    height: `${pane.height * 100}%`,
  };
}

/** A clip's layout, or `source`: the video as it is, which is how a highlights video plays it. */
export type CanvasLayout = SetupLayout | "source";

/** Where the main and facecam panes sit in the output for `layout` (§ 6.1's pane table). */
function panesFor(
  layout: CanvasLayout,
  source: SourceSize | null,
  facecamFraction: number,
): { main: Pane; facecam: Pane | null } {
  const band = fitToWidthFraction(source);
  switch (layout) {
    case "stacked": {
      // As in `lib/crop`'s pane aspects: a broken share falls back to the default
      // instead of becoming a "NaN%" pane that disagrees with them.
      const f = Math.min(
        0.95,
        Math.max(
          0.05,
          Number.isFinite(facecamFraction)
            ? facecamFraction
            : DEFAULT_FACECAM_FRACTION,
        ),
      );
      return {
        main: { top: f, height: 1 - f },
        facecam: { top: 0, height: f },
      };
    }
    case "screenshare": {
      const top = screenshareTopFraction(source);
      return {
        main: { top: 0, height: top },
        facecam: { top, height: 1 - top },
      };
    }
    case "fit":
      return { main: { top: (1 - band) / 2, height: band }, facecam: null };
    default:
      return { main: { top: 0, height: 1 }, facecam: null };
  }
}

/**
 * The lead video in its pane. With a `cropPath` the pane follows it at the playhead; only this
 * small component re-renders each frame then.
 */
function MainVideo({
  crop,
  cropPath,
  ratio,
  lead,
  mediaStartS,
  playing,
  playheadS,
  ...video
}: {
  crop: Rect;
  cropPath: readonly CropPathPoint[] | null;
  /** The pane's shape (`toRatio`). */
  ratio: number;
  lead: HTMLVideoElement | null;
  mediaStartS: number;
  playing: boolean;
  playheadS: number;
} & ComponentProps<"video">) {
  const timeS = useLiveTime(
    lead,
    mediaStartS,
    playing && cropPath !== null,
    playheadS,
  );
  const shown = cropPath ? cropOnPath(crop, cropPath, timeS) : crop;
  return (
    <video
      playsInline
      preload="metadata"
      className="absolute max-w-none object-fill"
      style={paneVideoPlacement(shown, ratio)}
      {...video}
    />
  );
}

/**
 * The 9:16 output preview: the source preview video laid out per layout in CSS, with the crop
 * boxes deciding which part of the frame each pane shows, and a caption sample in the chosen
 * style. Fill shows the main box; Split facecam the facecam box on top of the gameplay box;
 * Full frame the whole frame fit to width over a blurred copy; Screen share the frame (or its box)
 * on top and the facecam enlarged below.
 *
 * With `parts` it shows what the render does at the playhead instead: the facecam over the
 * gameplay while the facecam is on screen, one full crop the rest of the time.
 *
 * The lead `<video>` (the main pane's) keeps its element across layout changes, so playback
 * goes on; the other panes are muted followers. `onVideo` receives the lead element.
 */
export function EditorCanvas({
  src,
  label,
  layout: baseLayout,
  mainCrop: baseMainCrop,
  cropPath = null,
  parts = null,
  facecamCrop: baseFacecamCrop,
  facecamFocus: baseFacecamFocus = null,
  source,
  facecamFraction: baseFacecamFraction,
  captionStyle,
  captionOptions = null,
  captionLines = null,
  captionsLoading = false,
  captionsPreparing = false,
  mediaStartS = 0,
  playing = false,
  playheadS = 0,
  onVideo,
  onLoadedMetadata,
  onTimeUpdate,
  onPlayingChange,
  onError,
  overlay,
  className = "",
  style,
}: {
  /** The preview video, or null while it can't be played (the overlay says why). */
  src: string | null;
  /** The lead video's accessible name ("Preview of clip 1"). */
  label: string;
  layout: CanvasLayout;
  /** The main pane's box; ignored by Full frame and `source`, which show the whole frame. */
  mainCrop: Rect | null;
  /** How the main pane's box moves over the clip (§ 6.7), or null when it stays where it is. */
  cropPath?: readonly CropPathPoint[] | null;
  /**
   * The clip's framing part by part, each with its crops (`shownParts`), for a Split facecam clip
   * left to the server's framing: the part at the playhead replaces the layout and the boxes.
   */
  parts?: readonly FramedPart[] | null;
  /** The facecam pane's box (Split facecam, Screen share). */
  facecamCrop: Rect | null;
  /**
   * The streamer's face, when the server trims the facecam pane around it (its own facecam, the
   * box untouched); otherwise the pane shows the box's middle.
   */
  facecamFocus?: Rect | null;
  source: SourceSize | null;
  facecamFraction: number;
  /** The caption sample's style, or null for no captions. */
  captionStyle: CaptionStyle | null;
  /** The caption sample's colours and placement (§ 6.6a); null is the style's own look. */
  captionOptions?: CaptionOptions | null;
  /**
   * The clip's own caption lines (§ 6.9), in VOD time, drawn at the playhead; null shows a
   * labelled sample instead (no captioned render yet, or still loading).
   */
  captionLines?: readonly CaptionLine[] | null;
  /** The clip's captions are still being fetched: the sample's label says so. */
  captionsLoading?: boolean;
  /** The clip's captioned render is still being made (#349): the sample's label says so. */
  captionsPreparing?: boolean;
  /** VOD time of the preview video's first frame, and the playhead, for the clip's captions. */
  mediaStartS?: number;
  playing?: boolean;
  playheadS?: number;
  onVideo: (video: HTMLVideoElement | null) => void;
  onLoadedMetadata?: (video: HTMLVideoElement) => void;
  onTimeUpdate?: (video: HTMLVideoElement) => void;
  onPlayingChange?: (playing: boolean) => void;
  onError?: () => void;
  /** Drawn over the frame: loading, preparing and unavailable states. */
  overlay?: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  const [lead, setLead] = useState<HTMLVideoElement | null>(null);
  const attachLead = useCallback(
    (video: HTMLVideoElement | null) => {
      setLead(video);
      onVideo(video);
    },
    [onVideo],
  );

  const part = useLivePart(parts, lead, mediaStartS, playing, playheadS);
  const withFacecam = parts?.find((each) => each.facecam_crop) ?? null;
  const layout: CanvasLayout = !part
    ? baseLayout
    : part.facecam_crop
      ? "stacked"
      : "center_crop";
  const mainCrop = part?.crop ?? baseMainCrop;
  const facecamFraction = part?.facecam_fraction ?? baseFacecamFraction;
  const facecamCrop = part ? (part.facecam_crop ?? null) : baseFacecamCrop;
  const facecamFocus = part ? null : baseFacecamFocus;

  const panes = panesFor(layout, source, facecamFraction);
  const captionCenterY =
    layout === "screenshare" ? screenshareTopFraction(source) * 100 : 74;
  const captionMinimalBottom = layout === "screenshare" ? null : 19.3;
  const mainAspect =
    layout === "source"
      ? null
      : mainPaneAspect(layout, source, facecamFraction);
  const facecamAspect =
    layout === "source"
      ? null
      : facecamPaneAspect(layout, source, facecamFraction);
  const facecamPlacement =
    panes.facecam && facecamAspect !== null && facecamCrop
      ? paneVideoPlacement(
          facecamCrop,
          toRatio(facecamAspect, source),
          facecamFocus,
        )
      : null;

  return (
    <div
      data-testid="editor-canvas"
      data-layout={layout}
      data-part={part?.kind}
      className={`[container-type:inline-size] relative overflow-hidden rounded-card bg-surface-media ${layout === "source" ? "" : "aspect-[9/16]"} ${className}`}
      style={
        layout === "source"
          ? { aspectRatio: sourceAspect(source), ...style }
          : style
      }
    >
      {src && (
        <>
          {layout === "fit" ? (
            <FollowerVideo
              lead={lead}
              src={src}
              className="absolute inset-0 size-full scale-110 object-cover blur-xl"
            />
          ) : null}
          <div
            className="absolute overflow-hidden"
            style={paneStyle(panes.main)}
          >
            <MainVideo
              crop={mainAspect === null ? FULL_FRAME : (mainCrop ?? FULL_FRAME)}
              cropPath={cropPath}
              ratio={mainAspect === null ? 1 : toRatio(mainAspect, source)}
              lead={lead}
              mediaStartS={mediaStartS}
              playing={playing}
              playheadS={playheadS}
              ref={attachLead}
              src={src}
              aria-label={label}
              onLoadedMetadata={(event) =>
                onLoadedMetadata?.(event.currentTarget)
              }
              onTimeUpdate={(event) => onTimeUpdate?.(event.currentTarget)}
              onPlay={() => onPlayingChange?.(true)}
              onPause={() => onPlayingChange?.(false)}
              onEnded={() => onPlayingChange?.(false)}
              onError={() => onError?.()}
            />
          </div>
          {panes.facecam && facecamPlacement ? (
            <div
              key="facecam"
              data-testid="facecam-pane"
              className={`absolute overflow-hidden border-black/60 ${
                layout === "stacked" ? "border-b" : "border-t"
              }`}
              style={paneStyle(panes.facecam)}
            >
              <FollowerVideo
                lead={lead}
                src={src}
                className="absolute object-fill"
                style={facecamPlacement}
              />
            </div>
          ) : withFacecam ? (
            // Another part shows the facecam: its copy of the video stays loaded, out of sight,
            // so the pane isn't black for a moment when that part starts.
            <div
              key="facecam"
              className="absolute size-px overflow-hidden opacity-0"
            >
              <FollowerVideo lead={lead} src={src} className="absolute" />
            </div>
          ) : null}
        </>
      )}
      {captionStyle && (
        // The chosen caption look, with or without a playable preview. With the clip's own
        // lines (§ 6.9) it's the words its render burned in at the playhead; without them a
        // labelled sample shows the style, colours and placement. Where the renderer puts
        // captions (export/captions.py): centred about 74 % down, and `minimal` 370 px above
        // the bottom of the 1920 px frame (19.3 %). Screen share centres every style on the
        // seam above the enlarged facecam (`caption_center_y`). A placement (§ 6.6a) puts every
        // style at the top, middle or bottom instead. An overlay (loading, unavailable) covers it.
        <span
          data-testid="caption-sample"
          data-caption-source={captionLines ? "clip" : "sample"}
          className="pointer-events-none absolute inset-0 text-[7.8cqw]"
        >
          {captionLines ? (
            <LiveCaption
              lines={captionLines}
              lead={lead}
              mediaStartS={mediaStartS}
              playing={playing}
              playheadS={playheadS}
              style={captionStyle}
              options={captionOptions}
              centerY={captionCenterY}
              minimalBottom={captionMinimalBottom}
            />
          ) : (
            <CaptionSample
              style={captionStyle}
              options={captionOptions}
              centerY={captionCenterY}
              minimalBottom={captionMinimalBottom}
              words={SAMPLE_CAPTION_WORDS}
            />
          )}
        </span>
      )}
      {captionStyle && !captionLines ? (
        <span
          data-testid="caption-sample-label"
          className="pointer-events-none absolute top-2 left-2 rounded-full bg-black/65 px-2 py-0.5 text-[11px] font-medium text-white/85"
        >
          {captionsLoading
            ? "Loading captions…"
            : captionsPreparing
              ? "Sample captions · clip rendering…"
              : "Sample captions"}
        </span>
      ) : null}
      {overlay}
    </div>
  );
}
