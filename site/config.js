// The page's outside links, in one place. main.js points every link marked `data-link` at these,
// and plays the clip loops from the sample app. The `href`s in index.html are the same values,
// for visitors without JavaScript; tests/test_site.py fails if the two drift apart.
window.AUTOCLIPPER_SITE = {
  // The hosted sample app. "Try it" opens `<sampleApp>/?tour=1`, which starts its tour.
  sampleApp: "https://autoclipper-sample.vercel.app",

  // The Windows installer from the latest GitHub release.
  download:
    "https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe",

  // "Ten clips, ready to post": one loop per tile, in page order. `path` is the clip inside the
  // sample app; the tile loops seconds `from` to `to`. Each tile's still in assets/ is its poster
  // and what shows when the clip can't load. A new sample set changes the job IDs: update them.
  loops: [
    { path: "sample/media/job_74ce1af90c5fb90c/c006.mp4", from: 22, to: 29 },
    { path: "sample/media/job_670ab22c6591e841/c001.mp4", from: 1.2, to: 8.5 },
    { path: "sample/media/job_74ce1af90c5fb90c/c004.mp4", from: 17.3, to: 25 },
  ],
};
