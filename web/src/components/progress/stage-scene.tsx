// The scene drawn across the bottom of the VOD's thumbnail while it's analyzed (#307): what
// the current step is doing, in the app's own signal colours. It's decoration (the step list
// says the same in words), so it's hidden from assistive tech. With reduced motion it holds
// still: the clips in place, the chat and audio drawn, the moments marked.

import type { CSSProperties, ReactNode } from "react";

import { TOP_CLIPS } from "@/lib/top-clips";

import { MOTION } from "./motion";
import "./progress.css";
import type { StepKey } from "./steps";

/** Bars across the thumbnail. */
const BARS = 44;

/** Where the stream gets busy, as a share of its length, and how much. */
const BURSTS = [
  { at: 0.19, height: 0.72 },
  { at: 0.36, height: 0.3 },
  { at: 0.51, height: 0.95 },
  { at: 0.66, height: 0.36 },
  { at: 0.81, height: 0.82 },
];

/** The bars the Analyze scene marks as moments (the three big bursts). */
const MOMENTS = [8, 22, 35];

/**
 * A fixed, stream-like activity curve (0–1): a quiet, slightly noisy baseline with a few
 * bursts, so the bars read as chat or audio rather than noise. Seeded, so it's the same on
 * every render and on the server.
 */
function activity(seed: number): number[] {
  let x = seed;
  return Array.from({ length: BARS }, (_, i) => {
    x = (x * 16807) % 2147483647;
    const noise = x / 2147483647;
    const p = (i + 0.5) / BARS;
    const burst = BURSTS.reduce(
      (sum, b) => sum + b.height * Math.exp(-((p - b.at) ** 2) / 0.0012),
      0,
    );
    return Math.min(1, 0.12 + 0.2 * noise + burst);
  });
}

const CHAT = activity(7);
const AUDIO = activity(4111);

/**
 * The Chat scene's lines, like a stream's chat: a name in its colour, the message (some with an
 * emote). Widths are shares of the scene's width.
 */
const CHAT_LINES: readonly {
  name: string;
  nameW: number;
  msgW: number;
  emote: boolean;
}[] = [
  { name: "bg-accent", nameW: 0.13, msgW: 0.38, emote: false },
  { name: "bg-signal", nameW: 0.1, msgW: 0.22, emote: true },
  { name: "bg-loudness", nameW: 0.16, msgW: 0.5, emote: false },
  { name: "bg-status-done", nameW: 0.11, msgW: 0.14, emote: true },
  { name: "bg-accent", nameW: 0.14, msgW: 0.31, emote: false },
  { name: "bg-loudness", nameW: 0.09, msgW: 0.44, emote: true },
  { name: "bg-signal", nameW: 0.15, msgW: 0.27, emote: false },
];

function ChatLine({ line }: { line: (typeof CHAT_LINES)[number] }) {
  return (
    <div className="flex min-h-0 flex-1 items-center gap-[1.2%]">
      <span
        className={`block h-[42%] rounded-pill ${line.name}`}
        style={{ width: `${line.nameW * 100}%` }}
      />
      <span
        className="block h-[42%] rounded-pill bg-white/75"
        style={{ width: `${line.msgW * 100}%` }}
      />
      {line.emote && (
        <span className="block aspect-square h-[62%] rounded-[3px] bg-signal/90" />
      )}
    </div>
  );
}

function delay(seconds: number): CSSProperties {
  return { animationDelay: `${seconds.toFixed(3)}s` };
}

export function StageScene({
  step,
  animated,
}: {
  step: StepKey;
  animated: boolean;
}) {
  const anim = (name: string) => (animated ? name : "");
  let body: ReactNode;
  switch (step) {
    case "fetch":
      body = (
        <div className="flex h-full items-end justify-center gap-[3%]">
          {Array.from({ length: 6 }, (_, i) => (
            <span
              key={i}
              // Soft, like the other scenes' bars: viewer clips arriving, not outlined boxes.
              className={`flex aspect-video w-[13%] items-center justify-center rounded-[4px] border border-white/25 bg-white/15 text-white/85 ${anim(MOTION.clipTile)}`}
              style={animated ? delay(i * 0.28) : undefined}
            >
              <svg viewBox="0 0 10 10" className="h-[38%]" fill="currentColor">
                <path d="M2.5 1.5v7l6-3.5z" />
              </svg>
            </span>
          ))}
        </div>
      );
      break;
    case "chat":
      // The chat replay coming in: message lines scrolling up, fading out at the top. Two
      // copies of the lines, so the scroll loops without a jump; still under reduced motion.
      body = (
        <div
          data-testid="chat-scene"
          className="relative h-full overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,black_40%)]"
        >
          <div
            className={`absolute inset-x-0 top-0 flex h-[200%] flex-col ${anim(MOTION.chatScroll)}`}
          >
            {[...CHAT_LINES, ...CHAT_LINES].map((line, i) => (
              <ChatLine key={i} line={line} />
            ))}
          </div>
        </div>
      );
      break;
    case "audio":
      body = (
        <div className="flex h-full items-center gap-[2px]">
          {AUDIO.map((height, i) => (
            <span
              key={i}
              className={`block flex-1 origin-center rounded-pill bg-loudness ${anim(MOTION.audioBar)}`}
              style={{
                height: `${height * 100}%`,
                ...(animated ? delay(-(i % 11) * 0.1) : {}),
              }}
            />
          ))}
        </div>
      );
      break;
    case "analyze":
      // The stream timeline's two lanes, audio above chat, with the moments marked.
      body = (
        <div className="relative h-full">
          <div className="flex h-1/2 items-end gap-[2px] pb-[2px] opacity-60">
            {AUDIO.map((height, i) => (
              <span
                key={i}
                className="block flex-1 rounded-t-[2px] bg-loudness"
                style={{ height: `${height * 100}%` }}
              />
            ))}
          </div>
          <div className="flex h-1/2 items-start gap-[2px] pt-[2px] opacity-60">
            {CHAT.map((height, i) => (
              <span
                key={i}
                className="block flex-1 rounded-b-[2px] bg-signal"
                style={{ height: `${height * 100}%` }}
              />
            ))}
          </div>
          {MOMENTS.map((bar, n) => (
            <span
              key={bar}
              className={`absolute inset-y-[-4%] origin-center rounded-[4px] border-2 border-accent bg-accent/20 ${anim(MOTION.found[n])}`}
              style={{
                left: `${((bar - 1) / BARS) * 100}%`,
                width: `${(3 / BARS) * 100}%`,
              }}
            />
          ))}
          {animated && (
            <span
              className={`absolute inset-y-[-8%] w-0.5 -translate-x-1/2 rounded-pill bg-white ${MOTION.playhead}`}
            />
          )}
        </div>
      );
      break;
    case "render":
      body = (
        <div className="flex h-full items-end justify-center gap-[1.5%]">
          {Array.from({ length: TOP_CLIPS }, (_, i) => (
            <span
              key={i}
              className="relative block aspect-[9/16] w-[7%] overflow-hidden rounded-[3px] border border-white/45"
            >
              <span
                className={`absolute inset-0 origin-bottom bg-accent ${animated ? MOTION.frameFill : "opacity-70"}`}
                style={animated ? delay(i * 0.22) : undefined}
              />
            </span>
          ))}
        </div>
      );
      break;
  }
  return (
    <div
      aria-hidden="true"
      data-testid="stage-scene"
      data-step={step}
      data-animated={animated ? "true" : "false"}
      className={`pointer-events-none absolute inset-x-0 bottom-0 h-1/2 ${anim(MOTION.sceneIn)}`}
    >
      <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent" />
      <div className="absolute inset-x-[5%] top-[30%] bottom-[10%]">{body}</div>
    </div>
  );
}
