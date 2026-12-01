// Draws the layout previews the layout pickers show: `public/layouts/<layout>.webp` for each
// 9:16 layout, and the 16:9 example frame they're all made from, `public/layouts/frame.webp`.
//
// The example frame is drawn here from scratch: a made-up platformer with a facecam inset
// holding an illustrated figure. Nothing in it comes from a stream or shows a real person.
// Each preview is that frame put through one layout with the renderer's own geometry
// (`plan_reframe` in `src/autoclipper/export/reframe.py`, mirrored below for a 1920x1080
// source), so the four differ exactly the way exported clips do.
//
// Needs Playwright's Chromium, as the e2e tests do (`npx playwright install chromium`). Run from
// `web/`, and commit the images it writes:
//
//   node scripts/make-layout-previews.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
  "layouts",
);

// --- The renderer's geometry (reframe.py) ------------------------------------------------------

const SOURCE_WIDTH = 1920;
const SOURCE_HEIGHT = 1080;
const OUTPUT_WIDTH = 1080;
const OUTPUT_HEIGHT = 1920;
const DEFAULT_FACECAM_FRACTION = 0.35;
const MIN_SCREENSHARE_FACECAM_FRACTION = DEFAULT_FACECAM_FRACTION;
const FACECAM_CLEARANCE = 0.005;
const FIT_BLUR = { width: 216, height: 384, sigma: 12 };

/** The facecam overlay in the example frame and the face in it, as fractions of the frame. */
const FACECAM_REGION = {
  x: 36 / 1920,
  y: 684 / 1080,
  w: 480 / 1920,
  h: 360 / 1080,
};
const FACE = { x: 212 / 1920, y: 792 / 1080, w: 128 / 1920, h: 140 / 1080 };

/** Python's `round`: halves go to the even neighbour. */
function pyRound(x) {
  const floor = Math.floor(x);
  const rest = x - floor;
  if (rest > 0.5) return floor + 1;
  if (rest < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** `value - value % 2` with Python's modulo (never negative). */
const even = (value) => value - (((value % 2) + 2) % 2);

const rect = (x, y, width, height) => ({ x, y, width, height });

function pixelRect({ x, y, w, h }) {
  const left = even(pyRound(x * SOURCE_WIDTH));
  const top = even(pyRound(y * SOURCE_HEIGHT));
  const right = Math.min(SOURCE_WIDTH, pyRound((x + w) * SOURCE_WIDTH));
  const bottom = Math.min(SOURCE_HEIGHT, pyRound((y + h) * SOURCE_HEIGHT));
  return rect(left, top, even(right - left), even(bottom - top));
}

function anchored(start, length, size, center) {
  const wanted = pyRound(center - size / 2);
  return Math.min(Math.max(even(wanted), start), start + length - size);
}

/** `_crop_to_aspect`: the largest even rectangle of the target shape inside `r`. */
function cropToAspect(r, targetWidth, targetHeight, focus = null) {
  if (r.width * targetHeight > r.height * targetWidth) {
    const width = Math.max(
      2,
      even(Math.floor((r.height * targetWidth) / targetHeight)),
    );
    const x = focus
      ? anchored(r.x, r.width, width, focus.x + focus.width / 2)
      : r.x + even(Math.floor((r.width - width) / 2));
    return rect(x, r.y, width, r.height);
  }
  const height = Math.max(
    2,
    even(Math.floor((r.width * targetHeight) / targetWidth)),
  );
  const y = focus
    ? anchored(r.y, r.height, height, focus.y + focus.height / 2)
    : r.y + even(Math.floor((r.height - height) / 2));
  return rect(r.x, y, r.width, height);
}

/** `_fit_with_padding`: `r` scaled to fit the output, centred. */
function fitWithPadding(r, outWidth, outHeight) {
  let width;
  let height;
  if (r.width * outHeight >= r.height * outWidth) {
    width = outWidth;
    height = Math.min(
      outHeight,
      Math.max(2, even(pyRound((outWidth * r.height) / r.width))),
    );
  } else {
    height = outHeight;
    width = Math.min(
      outWidth,
      Math.max(2, even(pyRound((outHeight * r.width) / r.height))),
    );
  }
  return {
    crop: r,
    width,
    height,
    padX: even(Math.floor((outWidth - width) / 2)),
    padY: even(Math.floor((outHeight - height) / 2)),
  };
}

function padded(r) {
  const dx = even(pyRound(FACECAM_CLEARANCE * SOURCE_WIDTH));
  const dy = even(pyRound(FACECAM_CLEARANCE * SOURCE_HEIGHT));
  const left = Math.max(0, r.x - dx);
  const top = Math.max(0, r.y - dy);
  const right = Math.min(even(SOURCE_WIDTH), r.x + r.width + dx);
  const bottom = Math.min(even(SOURCE_HEIGHT), r.y + r.height + dy);
  return rect(left, top, right - left, bottom - top);
}

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, w) * Math.max(0, h);
}

/** `_avoid`: move `crop` inside `bounds` to the nearest place clear of `obstacle`. */
function avoid(crop, bounds, obstacle) {
  if (overlap(crop, obstacle) === 0) return crop;
  const offsets = (pos, start, span, size, lo, length) => {
    const last = start + span - size;
    return [
      ...new Set(
        [pos, start, last, lo + length, lo - size].map((value) =>
          Math.min(Math.max(value, start), last),
        ),
      ),
    ];
  };
  const xs = offsets(
    crop.x,
    bounds.x,
    bounds.width,
    crop.width,
    obstacle.x,
    obstacle.width,
  );
  const ys = offsets(
    crop.y,
    bounds.y,
    bounds.height,
    crop.height,
    obstacle.y,
    obstacle.height,
  );
  const clear = xs
    .flatMap((x) => ys.map((y) => rect(x, y, crop.width, crop.height)))
    .filter((candidate) => overlap(candidate, obstacle) === 0);
  if (clear.length === 0) return crop;
  const cost = (c) => Math.abs(c.x - crop.x) + Math.abs(c.y - crop.y);
  clear.sort((a, b) => cost(a) - cost(b) || a.x - b.x || a.y - b.y);
  return clear[0];
}

/**
 * Each layout as drawing steps: a part of the source (`src`, source pixels) drawn into a part
 * of the 1080x1920 output (`dst`), optionally blurred the way `fit` blurs its fill.
 */
function plans() {
  const frame = rect(0, 0, even(SOURCE_WIDTH), even(SOURCE_HEIGHT));
  const facecam = pixelRect(FACECAM_REGION);
  const focus = rect(
    FACE.x * SOURCE_WIDTH,
    FACE.y * SOURCE_HEIGHT,
    FACE.w * SOURCE_WIDTH,
    FACE.h * SOURCE_HEIGHT,
  );
  const whole = rect(0, 0, OUTPUT_WIDTH, OUTPUT_HEIGHT);

  // center_crop ("Fill"): the largest 9:16 area around the centre.
  const fill = [
    { src: cropToAspect(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT), dst: whole },
  ];

  // stacked ("Split facecam"): the facecam in the top 35 %, trimmed around the face; the
  // gameplay below, moved off the facecam.
  const topH = even(pyRound(OUTPUT_HEIGHT * DEFAULT_FACECAM_FRACTION));
  const botH = OUTPUT_HEIGHT - topH;
  let gameplay = cropToAspect(frame, OUTPUT_WIDTH, botH);
  const moved = avoid(gameplay, frame, padded(facecam));
  gameplay = moved === gameplay ? avoid(gameplay, frame, facecam) : moved;
  const stacked = [
    {
      src: cropToAspect(facecam, OUTPUT_WIDTH, topH, focus),
      dst: rect(0, 0, OUTPUT_WIDTH, topH),
    },
    { src: gameplay, dst: rect(0, topH, OUTPUT_WIDTH, botH) },
  ];

  // fit ("Full frame"): the whole frame at the output width over a blurred fill.
  const fitted = fitWithPadding(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT);
  const fit = [
    {
      src: cropToAspect(frame, OUTPUT_WIDTH, OUTPUT_HEIGHT),
      dst: whole,
      blur: true,
    },
    {
      src: frame,
      dst: rect(fitted.padX, fitted.padY, fitted.width, fitted.height),
    },
  ];

  // screenshare ("Screen share"): the whole frame on top, the facecam filling the rest.
  const topMax =
    OUTPUT_HEIGHT -
    even(pyRound(OUTPUT_HEIGHT * MIN_SCREENSHARE_FACECAM_FRACTION));
  const screenH = Math.min(
    topMax,
    Math.max(2, even(pyRound((OUTPUT_WIDTH * frame.height) / frame.width))),
  );
  const screen = fitWithPadding(frame, OUTPUT_WIDTH, screenH);
  if (screen.width !== OUTPUT_WIDTH || screen.height !== screenH) {
    throw new Error(
      "The example frame is 16:9: its screen pane needs no fill.",
    );
  }
  const screenshare = [
    { src: frame, dst: rect(0, 0, OUTPUT_WIDTH, screenH) },
    {
      src: cropToAspect(facecam, OUTPUT_WIDTH, OUTPUT_HEIGHT - screenH, focus),
      dst: rect(0, screenH, OUTPUT_WIDTH, OUTPUT_HEIGHT - screenH),
    },
  ];

  return { center_crop: fill, stacked, fit, screenshare };
}

// --- Drawing (runs in the browser) -------------------------------------------------------------

/**
 * Draws the example frame through each plan and returns WebP data URLs: the four 9:16
 * previews at `preview` size and the frame itself at `frame` size. Self-contained: Playwright
 * runs it in the page.
 */
function paint({ plans, preview, frameSize, blur, quality }) {
  const W = 1920;
  const H = 1080;

  // A tiny seeded random, so the stars land in the same places every run.
  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  function heart(ctx, x, y, size, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size / 32, size / 32);
    ctx.beginPath();
    ctx.moveTo(16, 29);
    ctx.bezierCurveTo(4, 20, -2, 12, 3, 6);
    ctx.bezierCurveTo(7, 1, 14, 2, 16, 8);
    ctx.bezierCurveTo(18, 2, 25, 1, 29, 6);
    ctx.bezierCurveTo(34, 12, 28, 20, 16, 29);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.stroke();
    ctx.restore();
  }

  function coin(ctx, x, y, r) {
    ctx.beginPath();
    ctx.ellipse(x, y, r * 0.8, r, 0, 0, Math.PI * 2);
    ctx.fillStyle = "#facc15";
    ctx.fill();
    ctx.lineWidth = r * 0.22;
    ctx.strokeStyle = "#a16207";
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(x, y, r * 0.22, r * 0.55, 0, 0, Math.PI * 2);
    ctx.fillStyle = "#fef08a";
    ctx.fill();
  }

  function block(ctx, x, y, s, top, side) {
    ctx.fillStyle = top;
    ctx.fillRect(x, y, s, s);
    ctx.strokeStyle = side;
    ctx.lineWidth = 6;
    ctx.strokeRect(x + 3, y + 3, s - 6, s - 6);
    ctx.beginPath();
    ctx.moveTo(x + 3, y + s / 2);
    ctx.lineTo(x + s - 3, y + s / 2);
    ctx.moveTo(x + s / 2, y + 3);
    ctx.lineTo(x + s / 2, y + s / 2);
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  /** The example frame, in 1920x1080 source coordinates. */
  function drawScene(ctx) {
    seed = 7;
    // Sky, carried past the frame's edges so a blurred fill doesn't fade to black there.
    const sky = ctx.createLinearGradient(0, 0, 0, 780);
    sky.addColorStop(0, "#120d2e");
    sky.addColorStop(0.42, "#4c1d95");
    sky.addColorStop(0.78, "#db2777");
    sky.addColorStop(1, "#fb923c");
    ctx.fillStyle = "#120d2e";
    ctx.fillRect(-W, -H, 3 * W, H);
    ctx.fillStyle = sky;
    ctx.fillRect(-W, 0, 3 * W, 780);
    ctx.fillStyle = "#fb923c";
    ctx.fillRect(-W, 780, 3 * W, 200);

    for (let i = 0; i < 70; i += 1) {
      const x = random() * W;
      const y = random() * 380;
      const r = 1.5 + random() * 2.5;
      ctx.globalAlpha = 0.35 + random() * 0.6;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // A striped sunset sun.
    const sunX = 1150;
    const sunY = 470;
    const sunR = 150;
    const glow = ctx.createRadialGradient(
      sunX,
      sunY,
      sunR * 0.6,
      sunX,
      sunY,
      sunR * 2.6,
    );
    glow.addColorStop(0, "rgba(253, 224, 71, 0.5)");
    glow.addColorStop(1, "rgba(253, 224, 71, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(sunX - sunR * 3, sunY - sunR * 3, sunR * 6, sunR * 6);
    ctx.save();
    ctx.beginPath();
    ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2);
    ctx.clip();
    const disc = ctx.createLinearGradient(0, sunY - sunR, 0, sunY + sunR);
    disc.addColorStop(0, "#fef08a");
    disc.addColorStop(1, "#f97316");
    ctx.fillStyle = disc;
    ctx.fillRect(sunX - sunR, sunY - sunR, sunR * 2, sunR * 2);
    ctx.fillStyle = "#e0457b";
    for (const [dy, h] of [
      [24, 8],
      [58, 12],
      [94, 16],
      [130, 20],
    ]) {
      ctx.fillRect(sunX - sunR, sunY + dy, sunR * 2, h);
    }
    ctx.restore();

    // Mountains, far and near.
    const ridge = (points, color) => {
      ctx.beginPath();
      ctx.moveTo(-W, 900);
      for (const [x, y] of points) ctx.lineTo(x, y);
      ctx.lineTo(2 * W, 900);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
    };
    ridge(
      [
        [-40, 560],
        [180, 420],
        [380, 540],
        [560, 380],
        [760, 560],
        [980, 470],
        [1180, 600],
        [1420, 400],
        [1640, 560],
        [1820, 450],
        [1980, 560],
      ],
      "#3b1a6e",
    );
    ridge(
      [
        [-40, 650],
        [240, 560],
        [470, 660],
        [700, 560],
        [930, 680],
        [1210, 590],
        [1470, 690],
        [1700, 590],
        [1980, 660],
      ],
      "#24124a",
    );

    // Rolling hills.
    ctx.beginPath();
    ctx.moveTo(-W, 1080);
    ctx.lineTo(-W, 790);
    ctx.lineTo(-20, 790);
    ctx.quadraticCurveTo(300, 690, 620, 780);
    ctx.quadraticCurveTo(960, 860, 1300, 760);
    ctx.quadraticCurveTo(1620, 680, 1940, 780);
    ctx.lineTo(2 * W, 780);
    ctx.lineTo(2 * W, 1080);
    ctx.closePath();
    ctx.fillStyle = "#0f5f5a";
    ctx.fill();

    // The ground: a grass edge over earth blocks, carried past the bottom edge.
    const groundY = 872;
    ctx.fillStyle = "#7c2d12";
    ctx.fillRect(-W, groundY, 3 * W, 2 * H);
    ctx.strokeStyle = "#5b1f0b";
    ctx.lineWidth = 5;
    for (let row = 0; row < 4; row += 1) {
      const y = groundY + 28 + row * 56;
      ctx.beginPath();
      ctx.moveTo(-W, y);
      ctx.lineTo(2 * W, y);
      ctx.stroke();
      for (let x = (row % 2) * 56 - 112; x < W + 112; x += 112) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x, y + 56);
        ctx.stroke();
      }
    }
    ctx.fillStyle = "#22c55e";
    ctx.fillRect(-W, groundY, 3 * W, 30);
    ctx.fillStyle = "#86efac";
    ctx.fillRect(-W, groundY, 3 * W, 8);

    // Floating blocks and a row of coins over them.
    for (let i = 0; i < 4; i += 1)
      block(ctx, 640 + i * 72, 600, 72, "#ea580c", "#7c2d12");
    block(ctx, 1240, 520, 72, "#facc15", "#a16207");
    for (let i = 0; i < 5; i += 1) {
      coin(ctx, 860 + i * 70, 470 - Math.sin((i / 4) * Math.PI) * 60, 22);
    }

    // The hero, mid-run: a round cyan figure with a red scarf.
    ctx.save();
    ctx.translate(960, groundY);
    ctx.fillStyle = "#ef4444";
    ctx.beginPath();
    ctx.moveTo(-30, -118);
    ctx.quadraticCurveTo(-110, -140, -150, -100);
    ctx.quadraticCurveTo(-100, -118, -40, -96);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#0e7490";
    ctx.beginPath();
    ctx.ellipse(-34, -14, 30, 18, 0, 0, Math.PI * 2);
    ctx.ellipse(36, -16, 30, 18, 0, 0, Math.PI * 2);
    ctx.fill();
    const body = ctx.createLinearGradient(0, -190, 0, -20);
    body.addColorStop(0, "#67e8f9");
    body.addColorStop(1, "#0891b2");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.ellipse(0, -100, 78, 84, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ef4444";
    ctx.fillRect(-62, -128, 124, 22);
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.ellipse(-4, -76, 16, 22, 0, 0, Math.PI * 2);
    ctx.ellipse(34, -76, 16, 22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#0f172a";
    ctx.beginPath();
    ctx.arc(2, -72, 8, 0, Math.PI * 2);
    ctx.arc(40, -72, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // A slime the hero is running at.
    ctx.save();
    ctx.translate(1350, groundY);
    ctx.fillStyle = "#a3e635";
    ctx.beginPath();
    ctx.moveTo(-70, 0);
    ctx.bezierCurveTo(-70, -110, 70, -110, 70, 0);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#1a2e05";
    ctx.beginPath();
    ctx.arc(-22, -44, 9, 0, Math.PI * 2);
    ctx.arc(18, -44, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // HUD: hearts and a coin count top-left, a minimap top-right, a hotbar bottom-centre.
    for (let i = 0; i < 3; i += 1) heart(ctx, 52 + i * 64, 44, 52, "#f43f5e");
    heart(ctx, 244, 44, 52, "rgba(255,255,255,0.18)");
    coin(ctx, 72, 152, 22);
    // "× 24" drawn as strokes, not text, so the picture doesn't depend on the installed fonts.
    ctx.save();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 7;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(108, 145);
    ctx.lineTo(124, 161);
    ctx.moveTo(124, 145);
    ctx.lineTo(108, 161);
    ctx.moveTo(142, 143);
    ctx.quadraticCurveTo(152, 131, 162, 140);
    ctx.quadraticCurveTo(168, 151, 157, 160);
    ctx.lineTo(142, 172);
    ctx.lineTo(166, 172);
    ctx.moveTo(194, 172);
    ctx.lineTo(194, 135);
    ctx.lineTo(177, 162);
    ctx.lineTo(203, 162);
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(1790, 140, 96, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
    ctx.stroke();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.7)";
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(1716, 170);
    ctx.lineTo(1770, 130);
    ctx.lineTo(1830, 150);
    ctx.lineTo(1860, 96);
    ctx.stroke();
    ctx.fillStyle = "#22d3ee";
    ctx.beginPath();
    ctx.arc(1790, 140, 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#a3e635";
    ctx.beginPath();
    ctx.arc(1834, 152, 9, 0, Math.PI * 2);
    ctx.fill();

    const slots = 5;
    const slot = 84;
    const gap = 12;
    const barX = 960 - (slots * slot + (slots - 1) * gap) / 2;
    for (let i = 0; i < slots; i += 1) {
      const x = barX + i * (slot + gap);
      ctx.beginPath();
      ctx.roundRect(x, 966, slot, slot, 14);
      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      ctx.fill();
      ctx.lineWidth = i === 0 ? 6 : 4;
      ctx.strokeStyle = i === 0 ? "#fde047" : "rgba(255, 255, 255, 0.45)";
      ctx.stroke();
    }
    // Hotbar items: a sword, a potion, a gem.
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 9;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(barX + 24, 1026);
    ctx.lineTo(barX + 62, 988);
    ctx.stroke();
    ctx.strokeStyle = "#a16207";
    ctx.beginPath();
    ctx.moveTo(barX + 20, 1014);
    ctx.lineTo(barX + 36, 1030);
    ctx.stroke();
    ctx.fillStyle = "#ec4899";
    ctx.beginPath();
    ctx.arc(barX + slot + gap + 42, 1016, 20, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(barX + slot + gap + 36, 982, 12, 18);
    ctx.fillStyle = "#38bdf8";
    ctx.beginPath();
    const gx = barX + 2 * (slot + gap) + 42;
    ctx.moveTo(gx, 984);
    ctx.lineTo(gx + 22, 1006);
    ctx.lineTo(gx, 1036);
    ctx.lineTo(gx - 22, 1006);
    ctx.closePath();
    ctx.fill();

    drawFacecam(ctx);
  }

  /** The streamer's webcam overlay, bottom-left: an illustrated figure in a room. */
  function drawFacecam(ctx) {
    const fx = 36;
    const fy = 684;
    const fw = 480;
    const fh = 360;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(fx, fy, fw, fh, 22);
    ctx.clip();
    const wall = ctx.createLinearGradient(0, fy, 0, fy + fh);
    wall.addColorStop(0, "#2a2350");
    wall.addColorStop(1, "#131027");
    ctx.fillStyle = wall;
    ctx.fillRect(fx, fy, fw, fh);
    // A violet light strip along the top, and its glow.
    const led = ctx.createLinearGradient(0, fy, 0, fy + 150);
    led.addColorStop(0, "rgba(167, 139, 250, 0.55)");
    led.addColorStop(1, "rgba(167, 139, 250, 0)");
    ctx.fillStyle = led;
    ctx.fillRect(fx, fy, fw, 150);
    ctx.fillStyle = "#c4b5fd";
    ctx.fillRect(fx, fy, fw, 7);
    // A framed picture and a shelf with things on it.
    ctx.fillStyle = "#3b2f6b";
    ctx.fillRect(fx + 34, fy + 52, 92, 118);
    ctx.fillStyle = "#f472b6";
    ctx.beginPath();
    ctx.arc(fx + 80, fy + 104, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#4c4380";
    ctx.fillRect(fx + 330, fy + 132, 130, 10);
    ctx.fillStyle = "#facc15";
    ctx.fillRect(fx + 344, fy + 96, 26, 36);
    ctx.fillStyle = "#22d3ee";
    ctx.fillRect(fx + 380, fy + 108, 34, 24);
    ctx.fillStyle = "#fb7185";
    ctx.beginPath();
    ctx.arc(fx + 436, fy + 116, 16, 0, Math.PI * 2);
    ctx.fill();

    // The figure: shoulders in a hoodie, a head with headphones and a mic, mid-laugh.
    const cx = 276;
    const cy = 862;
    ctx.fillStyle = "#f97316";
    ctx.beginPath();
    ctx.moveTo(cx - 150, fy + fh + 10);
    ctx.bezierCurveTo(cx - 150, 980, cx - 110, 950, cx - 40, 944);
    ctx.lineTo(cx + 40, 944);
    ctx.bezierCurveTo(cx + 110, 950, cx + 150, 980, cx + 150, fy + fh + 10);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "#c2410c";
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(cx - 44, 950);
    ctx.quadraticCurveTo(cx, 990, cx + 44, 950);
    ctx.stroke();
    ctx.fillStyle = "#c98d5f";
    ctx.fillRect(cx - 22, 910, 44, 40);
    ctx.fillStyle = "#e9b48a";
    ctx.beginPath();
    ctx.ellipse(cx, cy, 60, 68, 0, 0, Math.PI * 2);
    ctx.fill();
    // Hair.
    ctx.fillStyle = "#3b2416";
    ctx.beginPath();
    ctx.ellipse(cx, cy - 36, 64, 40, 0, Math.PI, Math.PI * 2);
    ctx.quadraticCurveTo(cx + 40, cy - 30, cx + 10, cy - 34);
    ctx.quadraticCurveTo(cx - 30, cy - 18, cx - 64, cy - 30);
    ctx.closePath();
    ctx.fill();
    // Eyes squeezed in a laugh, brows up, an open smile.
    ctx.strokeStyle = "#2b1a10";
    ctx.lineWidth = 6;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx - 22, cy + 2, 11, Math.PI * 1.1, Math.PI * 1.9);
    ctx.moveTo(cx + 33, cy + 2);
    ctx.arc(cx + 22, cy + 2, 11, Math.PI * 1.1, Math.PI * 1.9);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 36, cy - 20);
    ctx.lineTo(cx - 12, cy - 24);
    ctx.moveTo(cx + 12, cy - 24);
    ctx.lineTo(cx + 36, cy - 20);
    ctx.stroke();
    ctx.fillStyle = "#5b1313";
    ctx.beginPath();
    ctx.moveTo(cx - 24, cy + 24);
    ctx.quadraticCurveTo(cx, cy + 62, cx + 24, cy + 24);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(cx - 16, cy + 24, 32, 7);
    // Headphones and the mic.
    ctx.strokeStyle = "#18181b";
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.arc(cx, cy, 76, Math.PI * 1.06, Math.PI * 1.94);
    ctx.stroke();
    for (const side of [-1, 1]) {
      ctx.fillStyle = "#27272a";
      ctx.beginPath();
      ctx.roundRect(cx + side * 70 - 16, cy - 30, 32, 64, 12);
      ctx.fill();
      ctx.fillStyle = "#a78bfa";
      ctx.fillRect(cx + side * 70 - 4, cy - 18, 8, 40);
    }
    ctx.strokeStyle = "#18181b";
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.moveTo(cx - 66, cy + 26);
    ctx.quadraticCurveTo(cx - 60, cy + 58, cx - 30, cy + 54);
    ctx.stroke();
    ctx.fillStyle = "#18181b";
    ctx.beginPath();
    ctx.arc(cx - 28, cy + 54, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // The overlay's border.
    ctx.beginPath();
    ctx.roundRect(fx, fy, fw, fh, 22);
    ctx.lineWidth = 6;
    ctx.strokeStyle = "#a78bfa";
    ctx.stroke();
  }

  function canvas(width, height) {
    const element = document.createElement("canvas");
    element.width = width;
    element.height = height;
    const ctx = element.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    return [element, ctx];
  }

  /** Draws the scene's `src` area into `dst` of `ctx`. */
  function drawArea(ctx, src, dst) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(dst.x, dst.y, dst.width, dst.height);
    ctx.clip();
    ctx.translate(dst.x, dst.y);
    ctx.scale(dst.width / src.width, dst.height / src.height);
    ctx.translate(-src.x, -src.y);
    drawScene(ctx);
    ctx.restore();
  }

  /** `fit`'s fill: `src` scaled to the blur size, blurred, scaled up into `dst`. */
  function drawBlurred(ctx, src, dst) {
    // A margin of three sigmas, drawn from the scene beyond `src`, so the edges blur evenly.
    const margin = blur.sigma * 3;
    const [small, smallCtx] = canvas(
      blur.width + 2 * margin,
      blur.height + 2 * margin,
    );
    const sx = src.width / blur.width;
    const sy = src.height / blur.height;
    drawArea(
      smallCtx,
      {
        x: src.x - margin * sx,
        y: src.y - margin * sy,
        width: src.width + 2 * margin * sx,
        height: src.height + 2 * margin * sy,
      },
      { x: 0, y: 0, width: small.width, height: small.height },
    );
    const [blurred, blurredCtx] = canvas(small.width, small.height);
    blurredCtx.filter = `blur(${blur.sigma}px)`;
    blurredCtx.drawImage(small, 0, 0);
    ctx.drawImage(
      blurred,
      margin,
      margin,
      blur.width,
      blur.height,
      dst.x,
      dst.y,
      dst.width,
      dst.height,
    );
  }

  const images = {};
  for (const [layout, steps] of Object.entries(plans)) {
    const [full, fullCtx] = canvas(1080, 1920);
    fullCtx.fillStyle = "#000000";
    fullCtx.fillRect(0, 0, 1080, 1920);
    for (const step of steps) {
      if (step.blur) drawBlurred(fullCtx, step.src, step.dst);
      else drawArea(fullCtx, step.src, step.dst);
    }
    const [small, smallCtx] = canvas(preview.width, preview.height);
    smallCtx.drawImage(full, 0, 0, preview.width, preview.height);
    images[layout] = small.toDataURL("image/webp", quality);
  }
  const [frame, frameCtx] = canvas(frameSize.width, frameSize.height);
  drawArea(
    frameCtx,
    { x: 0, y: 0, width: W, height: H },
    { x: 0, y: 0, width: frame.width, height: frame.height },
  );
  images.frame = frame.toDataURL("image/webp", quality);
  return images;
}

// --- Main ----------------------------------------------------------------------------------------

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const images = await page.evaluate(paint, {
    plans: plans(),
    preview: { width: 360, height: 640 },
    frameSize: { width: 640, height: 360 },
    blur: FIT_BLUR,
    quality: 0.86,
  });
  mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, dataUrl] of Object.entries(images)) {
    if (!dataUrl.startsWith("data:image/webp")) {
      throw new Error(`The browser didn't encode ${name} as WebP.`);
    }
    const bytes = Buffer.from(
      dataUrl.slice(dataUrl.indexOf(",") + 1),
      "base64",
    );
    const path = join(OUT_DIR, `${name}.webp`);
    writeFileSync(path, bytes);
    console.log(`wrote ${path} (${(bytes.length / 1024).toFixed(1)} KB)`);
  }
} finally {
  await browser.close();
}
