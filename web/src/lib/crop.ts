// Crop box geometry for the clip editor (#271, api-contract.md § 6.1 and § 6.7). Boxes are
// normalized `Rect`s: x, y, w, h as fractions 0-1 of the source frame's width and height, the
// shape `POST /exports` takes for `crop` and `facecam_crop`.
//
// Aspects come in two units. A *pixel aspect* is width over height in real pixels (9:16 is
// 0.5625). A *ratio* is `w / h` of a normalized rect; on a 16:9 source a 9:16 box has the ratio
// (9 / 16) / (16 / 9) ≈ 0.316. `toRatio` and `pixelAspect` convert between them.

import {
  MIN_RECT_SIZE,
  type CropPathPoint,
  type FramedPart,
  type Framing,
  type Rect,
} from "@/lib/api/types";
import type { SetupLayout } from "@/lib/profiles";

/** A source frame's size in pixels. */
export interface SourceSize {
  width: number;
  height: number;
}

/** What the editor assumes before the framing or the video says otherwise. */
export const DEFAULT_SOURCE_SIZE: SourceSize = { width: 1920, height: 1080 };

/** Every export is 1080×1920 (§ 6.1). */
export const OUTPUT_WIDTH = 1080;
export const OUTPUT_HEIGHT = 1920;

/**
 * The tallest the Screen share top pane gets (§ 6.1): the frame fit to the 1080 px width, but at
 * most 1248 px, so the facecam below always keeps at least 35 % of the height.
 */
export const SCREENSHARE_MAX_TOP_HEIGHT = 1248;

/** `Framing.stacked_facecam_fraction` before the framing arrives (§ 6.7). */
export const DEFAULT_FACECAM_FRACTION = 0.35;

/** The facecam box when the server has no framing: a webcam in the bottom-left corner. */
export const FACECAM_GUESS: Rect = { x: 0.02, y: 0.62, w: 0.26, h: 0.34 };

/**
 * The facecam box may take any shape between these pixel aspects (1:2 to 3:1). The server fills
 * its pane with the largest part of the box that has the pane's shape (centred, or around the
 * face), as the canvas does, so a box outside these limits would mostly be cropped away anyway.
 */
export const FACECAM_MIN_ASPECT = 0.5;
export const FACECAM_MAX_ASPECT = 3;

/** How far one arrow key press moves a box, and with Shift. */
export const NUDGE_STEP = 0.01;
export const NUDGE_STEP_LARGE = 0.05;

/** How much one + or − press grows or shrinks a box, around its centre. */
export const SCALE_STEP = 1.05;

/** Rounding of the rects sent to the server (four decimals: under a pixel on a 4K source). */
const REQUEST_DIGITS = 4;
const EPSILON = 1e-9;

export type Corner = "nw" | "ne" | "sw" | "se";
export const CORNERS: readonly Corner[] = ["nw", "ne", "sw", "se"];

/** How a box may change shape: a fixed `ratio`, or anything between two ratios. */
export type BoxShape =
  | { kind: "locked"; ratio: number }
  | { kind: "free"; minRatio: number; maxRatio: number };

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/** The source's pixel aspect (16:9 is 1.778), falling back to 16:9 for a missing size. */
export function sourceAspect(source: SourceSize | null | undefined): number {
  if (!source || !(source.width > 0) || !(source.height > 0)) {
    return DEFAULT_SOURCE_SIZE.width / DEFAULT_SOURCE_SIZE.height;
  }
  return source.width / source.height;
}

/** The normalized `w / h` of a box whose pixel aspect is `aspect` on `source`. */
export function toRatio(aspect: number, source: SourceSize | null): number {
  return aspect / sourceAspect(source);
}

/** The pixel aspect of `rect` on `source`. */
export function pixelAspect(rect: Rect, source: SourceSize | null): number {
  return (rect.w / rect.h) * sourceAspect(source);
}

/** Whether `layout` takes a main crop box (all but Full frame, which shows the whole frame). */
export function usesMainCrop(layout: SetupLayout): boolean {
  return layout !== "fit";
}

/** Whether `layout` has a facecam pane: Split facecam and Screen share. */
export function usesFacecam(layout: SetupLayout): boolean {
  return layout === "stacked" || layout === "screenshare";
}

/**
 * The share of the output height the whole frame takes when fit to the 1080 px width: the
 * Full frame band (0.316 for a 16:9 source).
 */
export function fitToWidthFraction(source: SourceSize | null): number {
  return Math.min(1, OUTPUT_WIDTH / sourceAspect(source) / OUTPUT_HEIGHT);
}

/**
 * The share of the output height the Screen share top pane takes: the frame fit to width, capped
 * at `SCREENSHARE_MAX_TOP_HEIGHT` (0.316 for a 16:9 source, 0.5625 for a 1:1 one). The 1248 px
 * cap (0.65) only applies to sources narrower than about 0.865:1.
 */
export function screenshareTopFraction(source: SourceSize | null): number {
  return (
    Math.min(OUTPUT_WIDTH / sourceAspect(source), SCREENSHARE_MAX_TOP_HEIGHT) /
    OUTPUT_HEIGHT
  );
}

/** A fraction for the facecam pane that the layout can use (0.05-0.95). */
function safeFraction(fraction: number): number {
  return clamp(finiteOr(fraction, DEFAULT_FACECAM_FRACTION), 0.05, 0.95);
}

/**
 * The pixel aspect of the pane the main crop fills (§ 6.1): the whole 9:16 frame for Fill, the
 * gameplay pane below the facecam for Split facecam, the top pane for Screen share (the frame's
 * own shape, unless the 1248 px cap makes it wider). Null for Full frame, which takes no crop.
 */
export function mainPaneAspect(
  layout: SetupLayout,
  source: SourceSize | null,
  facecamFraction: number,
): number | null {
  switch (layout) {
    case "center_crop":
      return OUTPUT_WIDTH / OUTPUT_HEIGHT;
    case "stacked":
      return (
        OUTPUT_WIDTH / (OUTPUT_HEIGHT * (1 - safeFraction(facecamFraction)))
      );
    case "screenshare":
      return OUTPUT_WIDTH / (OUTPUT_HEIGHT * screenshareTopFraction(source));
    case "fit":
      return null;
  }
}

/**
 * The pixel aspect of the facecam pane (§ 6.1): the top `facecamFraction` of the frame for
 * Split facecam, everything below the top pane for Screen share. Null for the other layouts.
 */
export function facecamPaneAspect(
  layout: SetupLayout,
  source: SourceSize | null,
  facecamFraction: number,
): number | null {
  switch (layout) {
    case "stacked":
      return OUTPUT_WIDTH / (OUTPUT_HEIGHT * safeFraction(facecamFraction));
    case "screenshare":
      return (
        OUTPUT_WIDTH / (OUTPUT_HEIGHT * (1 - screenshareTopFraction(source)))
      );
    default:
      return null;
  }
}

/** The shape rule of the main box: locked to its pane. */
export function mainBoxShape(
  layout: SetupLayout,
  source: SourceSize | null,
  facecamFraction: number,
): BoxShape | null {
  const aspect = mainPaneAspect(layout, source, facecamFraction);
  return aspect === null
    ? null
    : { kind: "locked", ratio: toRatio(aspect, source) };
}

/** The shape rule of the facecam box: free, within the facecam aspect limits. */
export function facecamBoxShape(source: SourceSize | null): BoxShape {
  return {
    kind: "free",
    minRatio: toRatio(FACECAM_MIN_ASPECT, source),
    maxRatio: toRatio(FACECAM_MAX_ASPECT, source),
  };
}

/** The smallest box of `ratio` whose sides both reach the minimum size. */
export function minimumSize(ratio: number): { w: number; h: number } {
  const h = Math.max(MIN_RECT_SIZE, MIN_RECT_SIZE / ratio);
  return { w: h * ratio, h };
}

/**
 * `rect` made valid: every value finite, each side between the minimum and the whole frame, and
 * the box moved (not shrunk) back inside the frame.
 */
export function clampRect(rect: Rect): Rect {
  const w = clamp(finiteOr(rect.w, 1), MIN_RECT_SIZE, 1);
  const h = clamp(finiteOr(rect.h, 1), MIN_RECT_SIZE, 1);
  return {
    x: clamp(finiteOr(rect.x, 0), 0, 1 - w),
    y: clamp(finiteOr(rect.y, 0), 0, 1 - h),
    w,
    h,
  };
}

/** `rect` moved by `dx`, `dy` and stopped at the frame's edges. */
export function moveRect(rect: Rect, dx: number, dy: number): Rect {
  return clampRect({ ...rect, x: rect.x + dx, y: rect.y + dy });
}

/**
 * The largest box of `ratio` inside `rect`: what fills a pane of that shape. It's centred in
 * `rect`, or, given a `focus` (the streamer's face), centred on the focus and then moved back
 * inside `rect`, as the server's `_crop_to_aspect` places a facecam pane (§ 6.1).
 */
export function fitAspectInside(
  rect: Rect,
  ratio: number,
  focus?: Rect | null,
): Rect {
  if (!(ratio > 0)) return rect;
  let w = rect.w;
  let h = w / ratio;
  if (h > rect.h) {
    h = rect.h;
    w = h * ratio;
  }
  const centreX = focus ? focus.x + focus.w / 2 : rect.x + rect.w / 2;
  const centreY = focus ? focus.y + focus.h / 2 : rect.y + rect.h / 2;
  return {
    x: clamp(finiteOr(centreX - w / 2, rect.x), rect.x, rect.x + rect.w - w),
    y: clamp(finiteOr(centreY - h / 2, rect.y), rect.y, rect.y + rect.h - h),
    w,
    h,
  };
}

/**
 * `Framing.face` (§ 6.7): where the streamer's face is, when the server's facecam came with
 * one. An export that leaves the facecam box alone trims the facecam pane around it. Null when
 * there's none (older servers omit it) or it has no area.
 */
export function framingFace(
  framing: Pick<Framing, "face"> | null | undefined,
): Rect | null {
  const face = framing?.face;
  if (!face) return null;
  const finite = [face.x, face.y, face.w, face.h].every(Number.isFinite);
  return finite && face.w > 0 && face.h > 0 ? face : null;
}

/**
 * A box of `ratio` around `rect`'s centre, keeping its height where the frame allows: how a box
 * keeps its place when its pane changes shape (another layout, a new facecam split).
 */
export function withRatio(rect: Rect, ratio: number): Rect {
  if (!(ratio > 0)) return clampRect(rect);
  if (Math.abs(rect.w / rect.h - ratio) <= 1e-6 * ratio) {
    return clampRect(rect);
  }
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  let h = clamp(rect.h, 0, 1);
  let w = h * ratio;
  if (w > 1) {
    w = 1;
    h = w / ratio;
  }
  const min = minimumSize(ratio);
  if (h < min.h) {
    h = min.h;
    w = min.w;
  }
  return clampRect({ x: cx - w / 2, y: cy - h / 2, w, h });
}

/** `rect` within `shape`: re-locked to a locked ratio, or squeezed into the free limits. */
export function conformRect(rect: Rect, shape: BoxShape): Rect {
  if (shape.kind === "locked") return withRatio(rect, shape.ratio);
  const valid = clampRect(rect);
  const ratio = valid.w / valid.h;
  if (ratio > shape.maxRatio) return withRatio(valid, shape.maxRatio);
  if (ratio < shape.minRatio) return withRatio(valid, shape.minRatio);
  return valid;
}

/**
 * `rect` resized by dragging `corner` to `point` (normalized, may lie outside the frame), with
 * the opposite corner held still. A locked box keeps its ratio and grows along whichever side
 * the pointer asks more of; a free box follows the pointer within its ratio limits. Either way
 * it stays inside the frame and at least the minimum size.
 */
export function resizeRect(
  rect: Rect,
  corner: Corner,
  point: { x: number; y: number },
  shape: BoxShape,
): Rect {
  const east = corner === "ne" || corner === "se";
  const south = corner === "sw" || corner === "se";
  const anchorX = east ? rect.x : rect.x + rect.w;
  const anchorY = south ? rect.y : rect.y + rect.h;
  const px = clamp(finiteOr(point.x, anchorX), 0, 1);
  const py = clamp(finiteOr(point.y, anchorY), 0, 1);
  const wanted = {
    w: east ? px - anchorX : anchorX - px,
    h: south ? py - anchorY : anchorY - py,
  };
  const room = {
    w: east ? 1 - anchorX : anchorX,
    h: south ? 1 - anchorY : anchorY,
  };

  let w: number;
  let h: number;
  if (shape.kind === "locked") {
    const ratio = shape.ratio;
    const min = minimumSize(ratio);
    const most = Math.min(room.h, room.w / ratio);
    h = clamp(
      Math.max(wanted.h, wanted.w / ratio),
      min.h,
      Math.max(min.h, most),
    );
    w = h * ratio;
  } else {
    w = clamp(wanted.w, MIN_RECT_SIZE, Math.max(MIN_RECT_SIZE, room.w));
    h = clamp(wanted.h, MIN_RECT_SIZE, Math.max(MIN_RECT_SIZE, room.h));
    // Too wide or too tall: give up the side the pointer asked less of.
    if (w / h > shape.maxRatio) w = Math.max(h * shape.maxRatio, MIN_RECT_SIZE);
    if (w / h < shape.minRatio) h = Math.max(w / shape.minRatio, MIN_RECT_SIZE);
    if (w / h > shape.maxRatio + EPSILON) h = w / shape.maxRatio;
  }
  return clampRect({
    x: east ? anchorX : anchorX - w,
    y: south ? anchorY : anchorY - h,
    w,
    h,
  });
}

/**
 * `rect` grown (`factor` above 1) or shrunk around its centre, keeping its shape, the frame and
 * the minimum size: the keyboard's + and −.
 */
export function scaleRect(rect: Rect, factor: number, shape: BoxShape): Rect {
  const ratio = rect.w / rect.h;
  const min = minimumSize(ratio);
  let h = Math.max(rect.h * factor, min.h);
  let w = h * ratio;
  if (w > 1) {
    w = 1;
    h = w / ratio;
  }
  if (h > 1) {
    h = 1;
    w = h * ratio;
  }
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return conformRect({ x: cx - w / 2, y: cy - h / 2, w, h }, shape);
}

/**
 * What a key does to a box: arrows move it by 1 % (5 % with Shift), + and − resize it by one
 * step each way. Shift doesn't change the resize step: many keyboards need Shift to type "+"
 * (Shift+=) but not "−", so it would make the two uneven. Null for any other key.
 */
export function keyboardChange(
  rect: Rect,
  key: string,
  shiftKey: boolean,
  shape: BoxShape,
): Rect | null {
  const step = shiftKey ? NUDGE_STEP_LARGE : NUDGE_STEP;
  switch (key) {
    case "ArrowLeft":
      return moveRect(rect, -step, 0);
    case "ArrowRight":
      return moveRect(rect, step, 0);
    case "ArrowUp":
      return moveRect(rect, 0, -step);
    case "ArrowDown":
      return moveRect(rect, 0, step);
    case "+":
    case "=":
      return scaleRect(rect, SCALE_STEP, shape);
    case "-":
    case "_":
      return scaleRect(rect, 1 / SCALE_STEP, shape);
    default:
      return null;
  }
}

/**
 * How far the server keeps its own gameplay pane from the facecam, on every side, as a share of
 * the frame (`FACECAM_CLEARANCE` in `export/reframe.py`).
 */
export const FACECAM_CLEARANCE = 0.005;

/** A box in whole source pixels, the way the server cuts its panes. */
interface PixelBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Python's `round`, as the server rounds: an exact half goes to the even neighbour. Both sides
 * compute the same doubles, so the comparison is exact.
 */
function pyRound(value: number): number {
  const floor = Math.floor(value);
  if (value - floor === 0.5) return floor % 2 === 0 ? floor : floor + 1;
  return Math.round(value);
}

/** Down to an even number, as the server's `_even` (whose `%` is never negative). */
function even(value: number): number {
  return value - (((value % 2) + 2) % 2);
}

/** `rect` in the source's pixels, with even offsets and sizes (`_pixel_rect`). */
function toPixels(rect: Rect, width: number, height: number): PixelBox {
  const left = even(pyRound(rect.x * width));
  const top = even(pyRound(rect.y * height));
  const right = Math.min(width, pyRound((rect.x + rect.w) * width));
  const bottom = Math.min(height, pyRound((rect.y + rect.h) * height));
  return { x: left, y: top, w: even(right - left), h: even(bottom - top) };
}

/** The largest even box with the shape `targetW:targetH`, centred in `box` (`_crop_to_aspect`). */
function cropToAspect(
  box: PixelBox,
  targetW: number,
  targetH: number,
): PixelBox {
  if (box.w * targetH > box.h * targetW) {
    const w = Math.max(2, even(Math.floor((box.h * targetW) / targetH)));
    return {
      x: box.x + even(Math.floor((box.w - w) / 2)),
      y: box.y,
      w,
      h: box.h,
    };
  }
  const h = Math.max(2, even(Math.floor((box.w * targetH) / targetW)));
  return {
    x: box.x,
    y: box.y + even(Math.floor((box.h - h) / 2)),
    w: box.w,
    h,
  };
}

/** `box` grown by `FACECAM_CLEARANCE` on every side and clipped to the frame (`_padded`). */
function padded(box: PixelBox, width: number, height: number): PixelBox {
  const dx = even(pyRound(FACECAM_CLEARANCE * width));
  const dy = even(pyRound(FACECAM_CLEARANCE * height));
  const left = Math.max(0, box.x - dx);
  const top = Math.max(0, box.y - dy);
  const right = Math.min(even(width), box.x + box.w + dx);
  const bottom = Math.min(even(height), box.y + box.h + dy);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function overlapArea(a: PixelBox, b: PixelBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return Math.max(0, w) * Math.max(0, h);
}

/**
 * `crop` moved inside `bounds` to the nearest place that doesn't touch `obstacle` (`_avoid`):
 * it may stay, go to either edge of `bounds` or go to either side of `obstacle`, on each axis.
 * The nearest clear place wins (ties: the smaller x, then y); with none, it stays put.
 */
function avoid(crop: PixelBox, bounds: PixelBox, obstacle: PixelBox): PixelBox {
  if (overlapArea(crop, obstacle) === 0) return crop;
  const offsets = (
    pos: number,
    start: number,
    span: number,
    size: number,
    low: number,
    length: number,
  ) => {
    const last = start + span - size;
    const wanted = [pos, start, last, low + length, low - size];
    return [...new Set(wanted.map((value) => clamp(value, start, last)))];
  };
  const xs = offsets(
    crop.x,
    bounds.x,
    bounds.w,
    crop.w,
    obstacle.x,
    obstacle.w,
  );
  const ys = offsets(
    crop.y,
    bounds.y,
    bounds.h,
    crop.h,
    obstacle.y,
    obstacle.h,
  );
  let best: PixelBox | null = null;
  let bestDistance = Infinity;
  for (const x of xs) {
    for (const y of ys) {
      const candidate = { x, y, w: crop.w, h: crop.h };
      if (overlapArea(candidate, obstacle) !== 0) continue;
      const distance = Math.abs(x - crop.x) + Math.abs(y - crop.y);
      if (
        best === null ||
        distance < bestDistance ||
        (distance === bestDistance &&
          (x < best.x || (x === best.x && y < best.y)))
      ) {
        best = candidate;
        bestDistance = distance;
      }
    }
  }
  return best ?? crop;
}

/**
 * Where the server puts its own gameplay pane in a Split facecam render (#229): the largest
 * box of the pane's shape, centred, then moved to the nearest place that clears `facecam` with
 * `FACECAM_CLEARANCE` to spare, else that at least clears the facecam itself; it stays centred
 * if nothing clears it. Worked out in the source's pixels with the server's rounding, so the
 * canvas shows what the render would.
 */
export function stackedGameplayCrop(
  source: SourceSize | null,
  facecamFraction: number,
  facecam: Rect | null,
): Rect {
  const width =
    source && source.width > 0 && source.height > 0
      ? Math.round(source.width)
      : DEFAULT_SOURCE_SIZE.width;
  const height =
    source && source.width > 0 && source.height > 0
      ? Math.round(source.height)
      : DEFAULT_SOURCE_SIZE.height;
  const topHeight = even(
    pyRound(OUTPUT_HEIGHT * safeFraction(facecamFraction)),
  );
  const frame = toPixels({ x: 0, y: 0, w: 1, h: 1 }, width, height);
  const centred = cropToAspect(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT - topHeight);
  let placed = centred;
  if (facecam) {
    const webcam = toPixels(clampRect(facecam), width, height);
    placed = avoid(centred, frame, padded(webcam, width, height));
    if (placed === centred) placed = avoid(centred, frame, webcam);
  }
  return {
    x: placed.x / width,
    y: placed.y / height,
    w: placed.w / width,
    h: placed.h / height,
  };
}

/**
 * Where the main box starts: the largest box of its pane's shape, centred. For Split facecam
 * it's where the server puts its own gameplay pane, off `facecam` (`stackedGameplayCrop`).
 * Screen share starts with the whole frame (or its widest band when the pane is capped);
 * Full frame has no box.
 */
export function defaultMainCrop(
  layout: SetupLayout,
  source: SourceSize | null,
  facecamFraction: number,
  facecam: Rect | null,
): Rect | null {
  const shape = mainBoxShape(layout, source, facecamFraction);
  if (shape === null || shape.kind !== "locked") return null;
  if (layout === "stacked") {
    return stackedGameplayCrop(source, facecamFraction, facecam);
  }
  return clampRect(fitAspectInside({ x: 0, y: 0, w: 1, h: 1 }, shape.ratio));
}

/**
 * `box` where a clip's crop is at `timeS` (VOD seconds) along its `path` (§ 6.7 `crop_path`),
 * moving as the renderer moves it (`FollowReframePlan` in `export/reframe.py`): at once, or eased
 * in and out over `ease_s`.
 */
export function cropOnPath(
  box: Rect,
  path: readonly CropPathPoint[],
  timeS: number,
): Rect {
  let middle = path[0]?.x ?? 0.5;
  for (const [index, point] of path.entries()) {
    if (index === 0 || timeS < point.at_s - 0.0005) continue;
    const got =
      point.ease_s > 0 ? clamp((timeS - point.at_s) / point.ease_s, 0, 1) : 1;
    middle += (point.x - path[index - 1].x) * got * got * (3 - 2 * got);
  }
  return clampRect({ ...box, x: middle - box.w / 2 });
}

/**
 * Where the facecam box starts: the server's facecam (`Framing.facecam`), widened around its
 * centre to the minimum size (a detected box may be smaller, § 6.7) and kept within the facecam
 * shape limits; or a bottom-left guess without one.
 */
export function initialFacecam(
  facecam: Rect | null | undefined,
  source: SourceSize | null,
): Rect {
  const shape = facecamBoxShape(source);
  if (!facecam) return conformRect(FACECAM_GUESS, shape);
  const w = Math.max(finiteOr(facecam.w, 0), MIN_RECT_SIZE);
  const h = Math.max(finiteOr(facecam.h, 0), MIN_RECT_SIZE);
  if (w === facecam.w && h === facecam.h) return conformRect(facecam, shape);
  const cx = finiteOr(facecam.x, 0) + finiteOr(facecam.w, 0) / 2;
  const cy = finiteOr(facecam.y, 0) + finiteOr(facecam.h, 0) / 2;
  return conformRect({ x: cx - w / 2, y: cy - h / 2, w, h }, shape);
}

/**
 * `rect` as the request sends it: four decimals, inside the frame and at least the minimum size
 * after rounding (the server checks `x + w ≤ 1`, `w ≥ 0.05`).
 */
export function toRequestRect(rect: Rect): Rect {
  const scale = 10 ** REQUEST_DIGITS;
  const round = (value: number) => Math.round(value * scale) / scale;
  const valid = clampRect(rect);
  const w = clamp(round(valid.w), MIN_RECT_SIZE, 1);
  const h = clamp(round(valid.h), MIN_RECT_SIZE, 1);
  const x = clamp(round(valid.x), 0, round(1 - w));
  const y = clamp(round(valid.y), 0, round(1 - h));
  return { x, y, w, h };
}

/** Whether two boxes are the same to within rounding. */
export function sameRect(
  a: Rect | null | undefined,
  b: Rect | null | undefined,
  tolerance = 1e-4,
): boolean {
  if (!a || !b) return (a ?? null) === (b ?? null);
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.w - b.w) <= tolerance &&
    Math.abs(a.h - b.h) <= tolerance
  );
}

/** CSS percentages placing an element. */
export interface BoxPlacement {
  left: string;
  top: string;
  width: string;
  height: string;
}

function percent(value: number): string {
  return `${Number((value * 100).toFixed(4))}%`;
}

/** Where a box sits over the whole source frame, as CSS percentages of the frame. */
export function rectPlacement(rect: Rect): BoxPlacement {
  return {
    left: percent(rect.x),
    top: percent(rect.y),
    width: percent(rect.w),
    height: percent(rect.h),
  };
}

/**
 * How to place the source video inside a pane so that `rect` fills it: the video is scaled up
 * by `1 / w` and `1 / h` of the pane and shifted so the box's corner is the pane's corner. The
 * part shown is the largest box of `ratio` (the pane's shape) inside `rect`, centred, or around
 * `focus` (the face, for the server's own facecam), as the server renders it, so the video is
 * never stretched.
 */
export function paneVideoPlacement(
  rect: Rect,
  ratio: number,
  focus?: Rect | null,
): BoxPlacement {
  const shown = fitAspectInside(clampRect(rect), ratio, focus);
  return {
    left: percent(-shown.x / shown.w),
    top: percent(-shown.y / shown.h),
    width: percent(1 / shown.w),
    height: percent(1 / shown.h),
  };
}

/** Part times are rounded to the millisecond; a playhead put right on a cut is in the new part. */
const PART_EDGE_S = 0.0005;

/**
 * Which of a clip's framed `parts` (§ 6.7) shows at `timeS`: the last one that has started. Before
 * the clip that's the first part, after it the last.
 */
export function partIndexAt(
  parts: readonly FramedPart[],
  timeS: number,
): number {
  let index = 0;
  for (let i = 1; i < parts.length; i++) {
    if (parts[i]!.start_s <= timeS + PART_EDGE_S) index = i;
  }
  return index;
}

/** `parts` when every one says what it shows, so a canvas can show them; null otherwise. */
export function shownParts(
  parts: readonly FramedPart[] | null | undefined,
): readonly FramedPart[] | null {
  return parts?.length && parts.every((part) => part.crop) ? parts : null;
}
