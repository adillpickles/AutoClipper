"use client";

// A short burst of confetti for finishing a walkthrough (#347): about a hundred small pieces
// shot up from the bottom corners, falling back with a little flutter, gone in about 2.5 s. One
// canvas over the page that takes no clicks, sitting under the walkthrough's card. Colours are
// the theme's own. The walkthrough doesn't show it with reduced motion.

import { useEffect, useRef } from "react";

const PIECES = 110;
const LIFE_MS = 2600;
const GRAVITY = 0.00055; // px per ms²
const COLOUR_TOKENS = [
  "--accent",
  "--signal",
  "--status-done",
  "--ink-primary",
];

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  spin: number;
  angle: number;
  width: number;
  height: number;
  colour: string;
  delay: number;
}

function themeColours(): string[] {
  const style = getComputedStyle(document.documentElement);
  const colours = COLOUR_TOKENS.map((token) =>
    style.getPropertyValue(token).trim(),
  ).filter(Boolean);
  return colours.length > 0 ? colours : ["#a78bfa", "#f5a524", "#4ade80"];
}

/** Pieces from both bottom corners, aimed up and in. */
function launch(width: number, height: number, colours: string[]): Piece[] {
  return Array.from({ length: PIECES }, (_, i) => {
    const left = i % 2 === 0;
    const speed = 0.9 + Math.random() * 0.75; // px per ms
    // Up and towards the middle: 55–80° from the floor.
    const angle = ((55 + Math.random() * 25) * Math.PI) / 180;
    return {
      x: left ? -8 : width + 8,
      y: height + 8,
      vx: (left ? 1 : -1) * Math.cos(angle) * speed * (width / 1100),
      vy: -Math.sin(angle) * speed * Math.min(1.35, height / 640),
      spin: (Math.random() - 0.5) * 0.02,
      angle: Math.random() * Math.PI,
      width: 6 + Math.random() * 5,
      height: 9 + Math.random() * 7,
      colour: colours[i % colours.length],
      delay: Math.random() * 220,
    };
  });
}

export function Confetti() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const ratio = window.devicePixelRatio || 1;
    const width = window.innerWidth;
    const height = window.innerHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.scale(ratio, ratio);
    const pieces = launch(width, height, themeColours());
    const start = performance.now();
    let frame = 0;
    const draw = (now: number) => {
      const elapsed = now - start;
      context.clearRect(0, 0, width, height);
      for (const piece of pieces) {
        const t = elapsed - piece.delay;
        if (t <= 0) continue;
        const x = piece.x + piece.vx * t + Math.sin(t / 140 + piece.angle) * 6;
        const y = piece.y + piece.vy * t + GRAVITY * t * t;
        // Fade out over the last part of its life.
        context.globalAlpha = Math.max(0, Math.min(1, (LIFE_MS - t) / 600));
        context.save();
        context.translate(x, y);
        context.rotate(piece.angle + piece.spin * t);
        // A flutter: the piece turns, so it narrows and widens.
        const turn = Math.abs(Math.cos(t / 180 + piece.angle));
        context.fillStyle = piece.colour;
        context.fillRect(
          (-piece.width / 2) * turn,
          -piece.height / 2,
          piece.width * turn,
          piece.height,
        );
        context.restore();
      }
      context.globalAlpha = 1;
      if (elapsed < LIFE_MS + 250) frame = requestAnimationFrame(draw);
      else context.clearRect(0, 0, width, height);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-walkthrough-confetti=""
      className="pointer-events-none fixed inset-0 z-[69] size-full"
    />
  );
}
