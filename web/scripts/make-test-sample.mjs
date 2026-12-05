// A tiny synthetic sample set for the sample-mode e2e tests (#347): two made-up streams with six
// moments each, in the shapes `scripts/export_sample.py` writes, and FFmpeg test patterns for the
// media, so the tests need neither the real sample nor a network. Written to `public/sample-test/`
// (git-ignored; serve it with NEXT_PUBLIC_SAMPLE_BASE=/sample-test). Needs FFmpeg on PATH.
// Run with `npm run sample:test-set`; the Playwright sample config runs it first.

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
  "sample-test",
);
const T = "2026-12-01T20:00:00Z";
const CLIP_S = 12;
const PAD_S = 4;
const SOURCE_S = CLIP_S + 2 * PAD_S;

function ffmpeg(args, what) {
  const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], {
    stdio: "inherit",
  });
  if (result.error || result.status !== 0) {
    console.error(`FFmpeg failed for ${what}. Is it installed and on PATH?`);
    process.exit(1);
  }
}

function media() {
  const dir = join(out, "media");
  mkdirSync(dir, { recursive: true });
  const video = (size, seconds, file) =>
    ffmpeg(
      [
        "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=24:duration=${seconds}`,
        "-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${seconds}`,
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "36", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", "-shortest",
        join(dir, file),
      ],
      file,
    ); // prettier-ignore
  video("360x640", CLIP_S, "clip.mp4");
  video("640x360", SOURCE_S, "source.mp4");
  ffmpeg(
    [
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=1:duration=10",
      "-vf", "tile=10x1", "-frames:v", "1", join(dir, "filmstrip.jpg"),
    ],
    "filmstrip.jpg",
  ); // prettier-ignore
  ffmpeg(
    [
      "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=1:duration=1",
      "-frames:v", "1", join(dir, "thumbnail.jpg"),
    ],
    "thumbnail.jpg",
  ); // prettier-ignore
}

const GRADES = [
  ["A", "Far more laughing in chat than usual", "B", "Clearly louder than usual", "A", "Clipped far more than a typical moment"],
  ["B", "Clearly more chat than usual", "A", "Much louder than usual", "B", "Clipped more than a typical moment"],
  ["B", "More chat than usual", "C", "A little louder than usual", "C", "Clipped about as often as usual"],
  ["C", "A little more chat than usual", "B", "Clearly louder than usual", "D", "Hardly clipped"],
  ["C", "A little more chat than usual", "C", "A little louder than usual", "C", "Clipped about as often as usual"],
  ["D", "Chat about as usual", "C", "A little louder than usual", "B", "Clipped more than a typical moment"],
]; // prettier-ignore
const TITLES = [
  "Chat erupts laughing",
  "Loud reaction",
  "Viewer-clipped moment",
  "Chat surge",
  "Laughing chat",
  "Quiet stream moment",
];

function candidate(rank, startS, index) {
  const [chat, chatNote, audio, audioNote, clips, clipsNote] =
    GRADES[index % GRADES.length];
  return {
    candidate_id: `c${String(rank).padStart(3, "0")}`,
    rank,
    score: Number((3.5 - index * 0.4).toFixed(2)),
    start_s: startS,
    end_s: startS + CLIP_S,
    source: rank % 2 ? "both" : "discovered",
    n_viewer_clips: Math.max(0, 10 - rank),
    top_signals: ["chat_rate", "loudness"],
    title: TITLES[index % TITLES.length],
    reason: `${chatNote}, and ${audioNote.toLowerCase()}`,
    signal_details: [
      {
        kind: "chat_rate",
        label: "Chat rate",
        detail: "2.0× usual stream rate",
      },
      { kind: "loudness", label: "Loudness", detail: "6 dB above usual" },
    ],
    signal_strength: {
      chat_z: Number((2.5 - index * 0.3).toFixed(2)),
      audio_z: Number((2 - index * 0.2).toFixed(2)),
    },
    display_score: 90 - index * 9,
    grades: {
      chat: { grade: chat, note: chatNote },
      audio: { grade: audio, note: audioNote },
      viewer_clips: { grade: clips, note: clipsNote },
    },
  };
}

function stream(
  jobId,
  videoId,
  title,
  channel,
  { ranks, hiddenForLanguage, silentIds = new Set(), tourCandidateId },
) {
  const durationS = 3600;
  const candidates = ranks.map((rank, index) =>
    candidate(rank, 300 + (index + 1) * 400, index),
  );
  const options = {
    range_start_s: null,
    range_end_s: null,
    clip_length: "auto",
    outputs: { clips: true, highlights: false },
    layout: "stacked",
    caption_style: "classic",
    captions: true,
    caption_options: null,
  };
  const renders = {
    total: candidates.length,
    done: candidates.length,
    failed: 0,
    queuing: false,
  };
  const entries = {};
  for (const c of candidates) {
    const start = c.start_s - PAD_S;
    const end = c.end_s + PAD_S;
    const exportId = `exp_${jobId}_${c.candidate_id}`;
    const steps = Math.round((end - start) / 0.1);
    const lines = silentIds.has(c.candidate_id)
      ? []
      : [0, 1, 2, 3, 4].map((lineIdx) => ({
          text: `What a play ${lineIdx + 1}`,
          start_s: c.start_s + 1 + lineIdx * 2,
          end_s: c.start_s + 2.8 + lineIdx * 2,
          words: ["What", "a", "play"].map((word, i) => ({
            text: word,
            start_s: c.start_s + 1 + lineIdx * 2 + i * 0.5,
            end_s: c.start_s + 1.5 + lineIdx * 2 + i * 0.5,
          })),
        }));
    entries[c.candidate_id] = {
      media: {
        job_id: jobId,
        candidate_id: c.candidate_id,
        video_id: videoId,
        preview: {
          status: "available",
          kind: "video_file",
          url: "media/source.mp4",
          media_start_s: start,
          media_end_s: end,
          reason: null,
          message: null,
        },
        export: {
          status: "available",
          reason: null,
          message: null,
          min_start_s: start,
          max_end_s: end,
          max_duration_s: 90,
          layouts: ["center_crop", "stacked", "fit", "screenshare"],
        },
      },
      framing: {
        status: "ready",
        source_width: 640,
        source_height: 360,
        facecam: { x: 0.02, y: 0.6, w: 0.25, h: 0.35 },
        facecam_source: "detected",
        face: null,
        default_layout: "stacked",
        stacked_facecam_fraction: 0.35,
        message: null,
        parts: [{ start_s: c.start_s, end_s: c.end_s, kind: "facecam" }],
        facecam_remembered: null,
      },
      timeline: {
        status: "ready",
        message: null,
        start_s: start,
        end_s: end,
        step_s: 0.1,
        waveform: Array.from({ length: steps }, (_, i) =>
          Number((0.3 + 0.3 * Math.abs(Math.sin(i / 7))).toFixed(3)),
        ),
        chat: Array.from({ length: steps }, (_, i) =>
          Number((1 + Math.abs(Math.sin(i / 23)) * 4).toFixed(2)),
        ),
        filmstrip: {
          status: "ready",
          url: "media/filmstrip.jpg",
          frame_count: 10,
          frame_times_s: Array.from(
            { length: 10 },
            (_, i) => start + (i + 0.5) * ((end - start) / 10),
          ),
          tile_width: 160,
          tile_height: 90,
        },
      },
      captions: {
        status: "ready",
        export_id: exportId,
        start_s: c.start_s,
        end_s: c.end_s,
        lines,
      },
      export: {
        export_id: exportId,
        job_id: jobId,
        candidate_id: c.candidate_id,
        video_id: videoId,
        start_s: c.start_s,
        end_s: c.end_s,
        layout: "stacked",
        captions: true,
        state: "done",
        progress: null,
        error: null,
        download_url: "media/clip.mp4",
        filename: `${channel}_2026-12-01_${c.candidate_id}.mp4`,
        effective_layout: null,
        layout_note: null,
        crop: null,
        facecam_crop: null,
        caption_style: "classic",
        caption_options: null,
        layout_note_kind: null,
        parts: [{ start_s: c.start_s, end_s: c.end_s, kind: "facecam" }],
        facecam_remembered: null,
        created_at: T,
        started_at: T,
        updated_at: T,
        finished_at: T,
      },
    };
  }
  const job = {
    job_id: jobId,
    video_id: videoId,
    video_path: null,
    state: "done",
    progress: null,
    warnings: [],
    error: null,
    created_at: T,
    started_at: T,
    updated_at: T,
    finished_at: T,
    options,
    queue_position: null,
    automatic_renders: renders,
    video_source: "download",
  };
  const steps = 60;
  const result = {
    schema_version: "1.1",
    generated_at: T,
    vod: {
      video_id: videoId,
      title,
      broadcaster_id: `1${videoId.slice(-4)}`,
      broadcaster_display_name: channel,
      duration_s: durationS,
      created_at: T,
    },
    scorer: { kind: "heuristic", name: "chat_loudness", run_id: null },
    n_viewer_clips_total: 40,
    warnings: [],
    candidates,
    n_chat_messages: 12000,
    n_windows: 360,
    activity: {
      step_s: durationS / steps,
      chat: Array.from({ length: steps }, (_, i) =>
        Number((2 + Math.abs(Math.sin(i / 3)) * 6).toFixed(2)),
      ),
      loudness: Array.from({ length: steps }, (_, i) =>
        Number((-30 + Math.sin(i / 4) * 8).toFixed(1)),
      ),
    },
  };
  const summary = {
    job_id: jobId,
    video_id: videoId,
    video_path: null,
    state: "done",
    progress: null,
    title,
    broadcaster_id: result.vod.broadcaster_id,
    broadcaster_display_name: channel,
    duration_s: durationS,
    thumbnail_url: "media/thumbnail.jpg",
    candidate_count: candidates.length,
    result_available: true,
    export_count: candidates.length,
    missing_export_count: 0,
    highlights_count: 0,
    missing_highlights_count: 0,
    exports: candidates.map((c) => ({
      render_id: entries[c.candidate_id].export.export_id,
      kind: "export",
      candidate_id: c.candidate_id,
      state: "done",
      file_available: true,
      download_url: "media/clip.mp4",
      duration_s: CLIP_S,
      created_at: T,
      finished_at: T,
      automatic: true,
    })),
    highlights: [],
    warning_count: 0,
    error: null,
    created_at: T,
    started_at: T,
    updated_at: T,
    finished_at: T,
    options,
    queue_position: null,
    broadcaster_login: channel.toLowerCase(),
    profile_image_url: null,
    automatic_renders: renders,
    video_source: "download",
  };
  const curation = {
    top: candidates.length + hiddenForLanguage,
    hidden: hiddenForLanguage,
    hidden_for_language: hiddenForLanguage,
    hidden_unverified_captions: 0,
    tour_candidate_id: tourCandidateId,
  };
  return {
    summary,
    curation,
    doc: { job, result, curation, candidates: entries },
  };
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "jobs"), { recursive: true });
media();
const streams = [
  stream(
    "job_sample_a",
    "9100000001",
    "Synthetic stream A",
    "SampleStreamerA",
    {
      // Mirrors Kai's curated set: #1 and #3 hidden for language, #2 has no speech, tour opens c004.
      ranks: [2, 4, 5, 6, 7, 8],
      hiddenForLanguage: 2,
      silentIds: new Set(["c002"]),
      tourCandidateId: "c004",
    },
  ),
  stream(
    "job_sample_b",
    "9100000002",
    "Synthetic stream B",
    "SampleStreamerB",
    {
      // Mirrors caseoh_'s curated set: 1 clip hidden for language, tour opens c001.
      ranks: [1, 2, 3, 4, 5, 6],
      hiddenForLanguage: 1,
      tourCandidateId: "c001",
    },
  ),
];
const curation = {};
for (const { summary, curation: jobCuration, doc } of streams) {
  curation[summary.job_id] = jobCuration;
  writeFileSync(
    join(out, "jobs", `${summary.job_id}.json`),
    JSON.stringify(doc),
  );
}
writeFileSync(
  join(out, "index.json"),
  JSON.stringify(
    {
      format: 2,
      generated_at: T,
      jobs: streams.map((s) => s.summary),
      curation,
      dropped: [
        { job_id: "job_sample_a", candidate_id: "c001", reason: "language" },
        { job_id: "job_sample_a", candidate_id: "c003", reason: "language" },
        { job_id: "job_sample_b", candidate_id: "c007", reason: "language" },
      ],
    },
    null,
    1,
  ),
);
console.log(`wrote ${out}`);
