// The page's outside links, in one place. main.js points every link marked `data-link` at these,
// and plays the clip loops from the sample app. The `href`s in index.html are the same values,
// for visitors without JavaScript; tests/test_site.py fails if the two drift apart.
window.AUTOCLIPPER_SITE = {
  // The hosted sample app. "Try it" opens `<sampleApp>/?tour=1`, which starts its tour; "See the
  // math" opens `<sampleApp>/how-it-works`.
  sampleApp: "https://tryautoclipper.vercel.app",

  // The Windows installer from the latest GitHub release.
  downloadWindows:
    "https://github.com/adillpickles/AutoClipper/releases/latest/download/AutoClipper-Setup.exe",

  // The Mac app. It's built by hand on a Mac, so a later release may not have one: this names the
  // release that does. Change it when a newer AutoClipper.dmg is up (docs/development/mac-app.md).
  downloadMac:
    "https://github.com/adillpickles/AutoClipper/releases/download/v0.3.0/AutoClipper.dmg",

  // The repository. The GitHub icon and "Source on GitHub" open it; "Releases" and "All releases"
  // open `<repo>/releases`, "run it from source" the README's `<repo>#getting-started`, and the
  // guides `<repo>/blob/main/docs/user/windows-app.md` and `mac-app.md`.
  repo: "https://github.com/adillpickles/AutoClipper",

  // "Clips, ready to post": one loop per tile, in page order. `path` is the clip inside the
  // sample app; the tile loops seconds `from` to `to`. Each tile's still in assets/ is its poster
  // and what shows when the clip can't load. A new sample set changes the job IDs: update them.
  loops: [
    { path: "sample/media/job_0bd9a900ca7519de/c002.mp4", from: 26.6, to: 33.5 },
    { path: "sample/media/job_50749a851f9fa759/c001.mp4", from: 1, to: 8.5 },
    { path: "sample/media/job_0bd9a900ca7519de/c006.mp4", from: 9.5, to: 16.5 },
  ],
};
