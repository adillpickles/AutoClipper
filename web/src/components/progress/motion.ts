// The animation classes of `progress.css` (#307), as plain strings so no lookup can come back
// empty. The stylesheet is global (this app's `*.css` build rule makes every stylesheet
// global), which is why every name starts with `progress-`. Components that use these import
// "./progress.css" themselves.

export const MOTION = {
  /** The stage scene fading in when the step changes. */
  sceneIn: "progress-scene-in",
  clipTile: "progress-clip-tile",
  /** The Chat scene's message lines scrolling up. */
  chatScroll: "progress-chat-scroll",
  audioBar: "progress-audio-bar",
  playhead: "progress-playhead",
  /** The three moments the Analyze scene marks, in order. */
  found: ["progress-found-1", "progress-found-2", "progress-found-3"],
  frameFill: "progress-frame-fill",
  /** The ring the current step's node breathes out. */
  halo: "progress-halo",
  /** The segment sliding across a bar without a measured share. */
  slide: "progress-slide",
  /** A finished step's tick. */
  tickIn: "progress-tick-in",
} as const;
