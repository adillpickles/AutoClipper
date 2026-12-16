// Helpers for turning a Candidate into a display title, one-line reason, and structured
// contributing signals. Prefers server-supplied `title`, `reason`, and `signal_details`
// (schema 1.1; api-contract.md § 4.2) and falls back cleanly to `top_signals` and
// `n_viewer_clips` for older 1.0 results.
//
// The server's reason is one plain sentence with no numbers since #303; the numbers are in the
// details. A result saved before then has reasons like "Chat jumped to 6× its usual rate; 3
// viewer clips", which repeat its details word for word, so when it has `signal_strength` its
// reason is rewritten as a plain sentence from the same approximate grades `lib/score.ts` shows.

import type { Candidate, SignalDetail } from "@/lib/api/types";
import {
  estimatedGrades,
  type ClipContext,
  type EstimatedGrade,
} from "@/lib/score";

type CandidateSummary = Pick<
  Candidate,
  "top_signals" | "n_viewer_clips" | "title" | "reason" | "signal_details"
> &
  Partial<
    Pick<
      Candidate,
      "signal_strength" | "grades" | "start_s" | "end_s" | "ai_summary"
    >
  >;

// Prefixes of the feature names in docs/ml/features.md, most specific first.
const PHRASES: ReadonlyArray<
  [prefix: string, kind: string, label: string, phrase: string]
> = [
  [
    "chat_unique_rate",
    "chat_unique",
    "Unique chatters",
    "lots of viewers reacted",
  ],
  ["chat_msg_rate", "chat_rate", "Chat rate", "chat exploded"],
  ["chat_laugh_rate", "chat_laugh", "Chat reaction", "chat was laughing"],
  ["chat_hype_rate", "chat_hype", "Chat reaction", "chat got hyped"],
  ["chat_shock_rate", "chat_shock", "Chat reaction", "chat was shocked"],
  [
    "chat_keyword_rate",
    "chat_keyword",
    "Chat reaction",
    "chat called for a clip",
  ],
  ["chat_emote", "chat_emotes", "Emote density", "chat spammed emotes"],
  ["chat_caps_frac", "chat_caps", "All-caps chat", "chat was shouting"],
  [
    "chat_repeat_frac",
    "chat_repeat",
    "Repeated messages",
    "chat spammed the same message",
  ],
  [
    "chat_event_count",
    "chat_events",
    "Stream events",
    "subs and cheers rolled in",
  ],
  ["audio_evt_scream", "audio_event", "Audio event", "the streamer screamed"],
  ["audio_evt_laughter", "audio_event", "Audio event", "the streamer laughed"],
  ["audio_evt_cheer", "audio_event", "Audio event", "there was cheering"],
  ["audio_evt_music", "audio_event", "Audio event", "music kicked in"],
  ["audio_rms", "audio_loudness", "Audio loudness", "the streamer got loud"],
  [
    "audio_onset_rate",
    "audio_onset",
    "Audio activity",
    "a lot was happening on stream",
  ],
  ["speech_", "speech", "Speech", "the streamer reacted out loud"],
];

function matchSignal(
  signal: string,
): { kind: string; label: string; phrase: string } | null {
  for (const [prefix, kind, label, phrase] of PHRASES) {
    if (signal.startsWith(prefix)) return { kind, label, phrase };
  }
  return null;
}

function capitalize(text: string): string {
  return text.length > 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** Short human title for a candidate, preferring server `title` with a fallback for 1.0 results. */
export function titleFor(candidate: CandidateSummary): string {
  const serverTitle = candidate.title?.trim();
  if (serverTitle) return serverTitle;

  const hasChat = candidate.top_signals.some((s) => s.startsWith("chat_"));
  const hasAudio = candidate.top_signals.some((s) => s.startsWith("audio_"));
  if (hasChat && hasAudio) return "Loud audio & chat spike";
  if (hasChat) return "Chat surge";
  if (hasAudio) return "Loud audio spike";
  if (candidate.n_viewer_clips >= 3) return "Popular viewer clip";
  if (candidate.n_viewer_clips > 0) return "Viewer-clipped moment";
  return "Stream moment";
}

/**
 * One-line "why this moment" reason, preferring server `reason` with a fallback for 1.0 results.
 * `context` is the result's (`clipContextOf` in `lib/score.ts`): for an older result it grades
 * the viewer clips the same way the grades beside the sentence do.
 *
 * When the optional AI helper (#385) wrote a summary of the moment, that is the line instead;
 * without one (helper off, or its call failed) the reason shows as always.
 */
export function reasonFor(
  candidate: CandidateSummary,
  context?: ClipContext,
): string {
  const aiSummary = candidate.ai_summary?.trim();
  if (aiSummary) return aiSummary;
  return measuredReason(candidate, context);
}

/** The deterministic reason (`reasonFor` without the AI helper's summary). */
export function measuredReason(
  candidate: CandidateSummary,
  context?: ClipContext,
): string {
  const serverReason = candidate.reason?.trim();
  if (serverReason) {
    // Saved before #303 and quoting statistics its details also show: say it plainly instead.
    if (
      !candidate.grades &&
      candidate.signal_strength &&
      /\d/.test(serverReason)
    ) {
      return plainReason(candidate, serverReason, context);
    }
    return serverReason;
  }

  const phrases: string[] = [];
  for (const signal of candidate.top_signals) {
    const matched = matchSignal(signal);
    if (matched && !phrases.includes(matched.phrase)) {
      phrases.push(matched.phrase);
    }
    if (phrases.length === 2) break;
  }
  if (phrases.length === 0) {
    if (candidate.n_viewer_clips > 0) return "Viewers clipped this moment";
    // The contract's "Steady activity throughout" is for an empty `top_signals` only.
    return candidate.top_signals.length > 0
      ? "Chat and audio stood out here"
      : "Steady activity throughout";
  }
  return capitalize(phrases.join(" and "));
}

/** Structured contributing signals for the "Why" breakdown, with a fallback for 1.0 results. */
export function signalDetailsFor(candidate: CandidateSummary): SignalDetail[] {
  if (Array.isArray(candidate.signal_details)) {
    return candidate.signal_details;
  }

  const details: SignalDetail[] = [];
  const seenKinds = new Set<string>();
  for (const signal of candidate.top_signals) {
    const matched = matchSignal(signal);
    if (matched) {
      if (seenKinds.has(matched.kind)) continue;
      seenKinds.add(matched.kind);
      details.push({
        kind: matched.kind,
        label: matched.label,
        detail: capitalize(matched.phrase),
      });
    } else if (!seenKinds.has(signal)) {
      seenKinds.add(signal);
      details.push({
        kind: signal,
        label: "Signal",
        detail: signal,
      });
    }
  }
  if (candidate.n_viewer_clips > 0) {
    details.push({
      kind: "viewer_clips",
      label: "Viewer clips",
      detail:
        candidate.n_viewer_clips === 1
          ? "1 viewer clip overlaps this moment"
          : `${candidate.n_viewer_clips} viewer clips overlap this moment`,
    });
  }
  return details;
}

// --- Plain reasons for results saved before #303 ------------------------------------------------

type Mood = "laugh" | "hype" | "shock";

const CHAT_PHRASE: Record<Mood | "none", { A: string; B: string }> = {
  laugh: { A: "chat erupted in laughter", B: "chat laughed" },
  hype: { A: "chat went wild with hype", B: "chat got hyped" },
  shock: { A: "chat erupted in shock", B: "chat reacted in shock" },
  none: { A: "chat exploded", B: "chat spiked" },
};

const CLIPS_PHRASE = {
  A: "lots of viewers clipped it",
  B: "a few viewers clipped it",
} as const;

const RANKED_LOWER = "; ranked lower:";

function strong(grade: EstimatedGrade): "A" | "B" | null {
  return grade.grade === "A" || grade.grade === "B" ? grade.grade : null;
}

/**
 * How older reasons and titles named a chat reaction, by mood. Only chat's own wording counts:
 * "laughter detected in audio", "Big laugh moment" and "Loud scream" were the streamer, not chat.
 */
const CHAT_MOOD_WORDS: readonly [Mood, RegExp][] = [
  [
    "laugh",
    /laugh reactions|laughing chat|chat erupts laughing|laughter & chat burst/,
  ],
  ["hype", /hype reactions|chat got hyped|hype chat|hype shout|hyped-up chat/],
  ["shock", /shocked reactions|reacted with shock|shocked chat|shocked shout/],
];

/**
 * The server's wording rules applied to a result saved before them: name only what is graded A
 * or B (the mild Cs only when nothing is higher), no numbers, and keep what lowered the rank.
 * The chat reaction comes from the old reason's or title's chat wording; it can't be measured
 * again.
 */
function plainReason(
  candidate: CandidateSummary,
  oldReason: string,
  context?: ClipContext,
): string {
  const grades = estimatedGrades(candidate, context);
  const words = `${oldReason} ${candidate.title ?? ""}`.toLowerCase();
  const mood: Mood | "none" =
    CHAT_MOOD_WORDS.find(([, pattern]) => pattern.test(words))?.[0] ?? "none";

  const chatGrade = strong(grades.chat);
  const audioGrade = strong(grades.audio);
  const chat = chatGrade ? CHAT_PHRASE[mood][chatGrade] : null;
  const audio = audioGrade
    ? words.includes("loudest moment of the stream")
      ? "the stream hit its loudest point"
      : audioGrade === "A"
        ? "the audio got really loud"
        : "the audio got loud"
    : null;
  let main = chat && audio ? `${chat} while ${audio}` : (chat ?? audio);
  if (!main) {
    const mildChat = grades.chat.grade === "C";
    const mildAudio = grades.audio.grade === "C";
    if (mildChat && mildAudio) main = "chat and audio picked up a little";
    else if (mildChat) main = "chat picked up a little";
    else if (mildAudio) main = "the audio got a little louder";
  }
  const clipsGrade = strong(grades.viewer_clips);
  const clips = clipsGrade ? CLIPS_PHRASE[clipsGrade] : null;
  const sentence =
    main && clips
      ? `${main}, and ${clips}`
      : (main ?? clips ?? "nothing stood out much here");
  const lowered = oldReason.indexOf(RANKED_LOWER);
  const suffix = lowered >= 0 ? oldReason.slice(lowered) : "";
  return capitalize(sentence) + suffix;
}
