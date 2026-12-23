// Outside links: config.js holds the sample app's, the downloads' and the repository's URLs in
// one place. The hrefs in index.html already carry the same values, so without JavaScript every
// link still works.
const SITE = window.AUTOCLIPPER_SITE ?? {};
(() => {
  const sampleApp = SITE.sampleApp ? SITE.sampleApp.replace(/\/+$/, "") : null;
  const repo = SITE.repo ? SITE.repo.replace(/\/+$/, "") : null;
  const targets = {
    sample: sampleApp ? `${sampleApp}/?tour=1` : null,
    math: sampleApp ? `${sampleApp}/how-it-works` : null,
    downloadWindows: SITE.downloadWindows ?? null,
    downloadMac: SITE.downloadMac ?? null,
    repo,
    releases: repo ? `${repo}/releases` : null,
    source: repo ? `${repo}#getting-started` : null,
    guideWindows: repo ? `${repo}/blob/main/docs/user/windows-app.md` : null,
    guideMac: repo ? `${repo}/blob/main/docs/user/mac-app.md` : null,
  };
  for (const link of document.querySelectorAll("a[data-link]")) {
    const href = targets[link.dataset.link];
    if (href) link.href = href;
  }
})();

// Mac download: the link downloads as usual, and a pop-up shows how to open the app the first
// time. "See the steps" opens it again. Without JavaScript (or <dialog>) the Mac guide has them.
(() => {
  const dialog = document.querySelector("#mac-steps");
  if (typeof dialog?.showModal !== "function") return;
  const started = dialog.querySelector("[data-mac-started]");
  const open = (downloading) => {
    started.hidden = !downloading;
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
  };

  for (const link of document.querySelectorAll('a[data-link="downloadMac"]')) {
    link.addEventListener("click", () => open(true));
  }
  for (const button of document.querySelectorAll("[data-mac-steps]")) {
    button.hidden = false;
    button.addEventListener("click", () => open(false));
  }
  dialog.querySelector("[data-mac-close]").addEventListener("click", () => dialog.close());
  // A press on the dark area around the pop-up closes it; one that only ends there doesn't.
  dialog.addEventListener("pointerdown", (event) => {
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });
})();

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// Hero headline: cycle the last words every 2.5 s while the headline is on screen and the tab is
// visible, and never moves with reduced motion. It doesn't pause on hover: a mouse resting on the
// big headline made it look stuck. The markup already shows the first phrase, so without
// JavaScript it's a plain headline.
(() => {
  const rotator = document.querySelector("[data-rotator]");
  if (!rotator) return;
  const words = [...rotator.querySelectorAll(".rotator-word")];
  if (words.length < 2) return;
  const heading = rotator.closest("h1") ?? rotator;
  const INTERVAL = 2500;
  let index = 0;
  let timer = 0;
  let onScreen = true;

  const show = (next) => {
    if (next === index) return;
    const current = words[index];
    current.classList.remove("is-active");
    current.classList.add("is-leaving");
    // Once it has faded out, drop it back below the line, ready to rise in again.
    setTimeout(() => current.classList.remove("is-leaving"), 500);
    words[next].classList.add("is-active");
    index = next;
  };
  const running = () =>
    !reduceMotion.matches && onScreen && document.visibilityState === "visible";
  const schedule = () => {
    clearTimeout(timer);
    timer = 0;
    if (!running()) return;
    timer = setTimeout(() => {
      show((index + 1) % words.length);
      schedule();
    }, INTERVAL);
  };

  document.addEventListener("visibilitychange", schedule);
  reduceMotion.addEventListener("change", () => {
    if (reduceMotion.matches) show(0);
    schedule();
  });
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      onScreen = entries.some((entry) => entry.isIntersecting);
      schedule();
    }).observe(heading);
  } else {
    schedule();
  }
})();

// Scroll motion: blocks below the fold fade and rise in as they reach the viewport (with a short
// stagger when several arrive together), and the hero shot settles flat over the first scroll.
// The inline script in <head> sets html.motion only when motion is allowed; styles.css keys
// everything on it, so without JavaScript or with reduced motion the page is simply static.
(() => {
  const root = document.documentElement;
  if (!root.classList.contains("motion")) return;

  const REVEAL = [
    ".section-head",
    ".clips > li",
    ".steps > li",
    ".try-media",
    ".demo",
    ".screens > .screen",
    ".get-card",
  ].join(", ");
  const STAGGER = 40;
  const MAX_DELAY = 120;
  const targets = [...document.querySelectorAll(REVEAL)];

  const reveal = (elements) => {
    elements.forEach((element, i) => {
      element.style.setProperty("--reveal-delay", `${Math.min(i * STAGGER, MAX_DELAY)}ms`);
      element.classList.add("is-in");
    });
  };

  const observer = new IntersectionObserver(
    (entries) => {
      // Anything in view, or already scrolled past, comes in; the batch is in page order.
      const arriving = entries
        .filter((entry) => entry.isIntersecting || entry.boundingClientRect.bottom < 0)
        .map((entry) => entry.target)
        .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      arriving.forEach((element) => observer.unobserve(element));
      reveal(arriving);
    },
    { rootMargin: "0px 0px -8% 0px" },
  );

  // Only hide what's fully below the viewport right now, so nothing visible ever blinks out.
  const fold = window.innerHeight;
  for (const element of targets) {
    element.classList.add("reveal");
    if (element.getBoundingClientRect().top < fold) {
      element.classList.add("is-in");
    } else {
      observer.observe(element);
    }
  }

  // Hero shot: 0 at the top of the page, 1 once the visitor has scrolled half a screen.
  const shot = document.querySelector(".hero-shot");
  let frame = 0;
  const settle = () => {
    window.removeEventListener("scroll", onScroll);
    shot?.classList.add("is-settled");
  };
  const update = () => {
    frame = 0;
    const progress = Math.min(1, Math.max(0, window.scrollY / (window.innerHeight * 0.5)));
    shot.style.setProperty("--hero-in", progress.toFixed(3));
    if (progress >= 1) settle();
  };
  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  if (shot) {
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  // If reduced motion is switched on mid-visit, stop everything and show the page as is.
  reduceMotion.addEventListener("change", () => {
    if (!reduceMotion.matches) return;
    observer.disconnect();
    settle();
    targets.forEach((element) => element.classList.add("is-in"));
    root.classList.remove("motion");
  });
})();

// Demo video: play it while it's on screen, and only when the visitor hasn't asked for reduced
// motion. The markup has no autoplay attribute and preload="none", so nothing downloads until
// the clip is about to scroll into view; without JavaScript it's a poster with controls.
(() => {
  const video = document.querySelector("video[data-autoplay]");
  if (!video || !("IntersectionObserver" in window)) return;
  const reduce = reduceMotion;
  let visible = false;
  let pausedByUser = false;
  const sync = () => {
    if (visible && !reduce.matches && !pausedByUser && document.visibilityState === "visible") {
      video.play().catch(() => {});
    } else if (!video.paused) {
      video.pause();
    }
  };
  video.addEventListener("pause", () => {
    if (visible && !reduce.matches && document.visibilityState === "visible") pausedByUser = true;
  });
  video.addEventListener("play", () => {
    pausedByUser = false;
  });
  new IntersectionObserver(
    (entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      sync();
    },
    { rootMargin: "200px 0px", threshold: 0.25 },
  ).observe(video);
  document.addEventListener("visibilitychange", sync);
  reduce.addEventListener("change", sync);
})();

// Clip loops: each tile in "Clips, ready to post" plays a few muted seconds of its clip from
// the sample app (config.js), only while it's on screen and only without reduced motion. The
// still under it stays as the poster, and stays alone if the clip can't load. The round button
// beside the heading pauses and resumes all three; the choice holds while scrolling and, for the
// rest of the visit, across reloads.
(() => {
  const loops = Array.isArray(SITE.loops) ? SITE.loops : [];
  const base = (SITE.sampleApp ?? "").replace(/\/+$/, "");
  const tiles = [...document.querySelectorAll("[data-loop]")];
  if (!base || !loops.length || !tiles.length || !("IntersectionObserver" in window)) return;

  const players = new Map();
  const toggle = document.querySelector("[data-loop-toggle]");
  const STORE = "autoclipper-clips-paused";
  let stopped = false;
  try {
    stopped = sessionStorage.getItem(STORE) === "1";
  } catch {
    // Storage can be blocked; the button still works for this page view.
  }
  const showToggle = () => {
    if (!toggle) return;
    toggle.hidden = reduceMotion.matches;
    toggle.toggleAttribute("data-paused", stopped);
    toggle.setAttribute("aria-label", stopped ? "Play the clips" : "Pause the clips");
  };

  const make = (tile) => {
    const loop = loops[Number(tile.dataset.loop)];
    if (!loop?.path) return null;
    const from = Number(loop.from) || 0;
    const to = Number(loop.to) || 0;
    const video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("aria-hidden", "true");
    video.tabIndex = -1;
    video.disablePictureInPicture = true;
    video.src = `${base}/${loop.path.replace(/^\/+/, "")}#t=${from}`;
    const restart = () => {
      video.currentTime = from;
    };
    video.addEventListener("timeupdate", () => {
      if (to > from && video.currentTime >= to) restart();
    });
    video.addEventListener("ended", () => {
      restart();
      video.play().catch(() => {});
    });
    video.addEventListener("playing", () => {
      video.classList.add("is-playing");
      showToggle();
    });
    video.addEventListener("error", () => {
      players.set(tile, null);
      video.remove();
    });
    tile.append(video);
    return video;
  };

  const sync = (tile, visible) => {
    let video = players.get(tile);
    if (video === null) return; // it failed to load: the still stays
    if (visible && !stopped && !reduceMotion.matches && document.visibilityState === "visible") {
      if (!video) {
        video = make(tile);
        players.set(tile, video);
        if (!video) return;
      }
      video.play().catch(() => {});
    } else if (video && !video.paused) {
      video.pause();
    }
  };

  const visible = new Set();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
        sync(entry.target, entry.isIntersecting);
      }
    },
    { threshold: 0.35 },
  );
  tiles.forEach((tile) => observer.observe(tile));
  const syncAll = () => tiles.forEach((tile) => sync(tile, visible.has(tile)));
  document.addEventListener("visibilitychange", syncAll);
  // Paused before any clip ever played: show the button anyway, so the clips can be started.
  if (stopped && !reduceMotion.matches) showToggle();
  toggle?.addEventListener("click", () => {
    stopped = !stopped;
    try {
      sessionStorage.setItem(STORE, stopped ? "1" : "0");
    } catch {
      // Not remembered across reloads; the page still pauses.
    }
    showToggle();
    syncAll();
  });
  reduceMotion.addEventListener("change", () => {
    if (toggle) {
      if (reduceMotion.matches) toggle.hidden = true;
      else if (stopped) showToggle();
    }
    syncAll();
    // With reduced motion switched on mid-visit, go back to the stills.
    if (reduceMotion.matches) {
      for (const video of players.values()) video?.classList.remove("is-playing");
    }
  });
})();

// Try it yourself: a short, muted walkthrough of the sample loops over the picture while it's on
// screen. Like the clip loops it never loads with reduced motion, the picture stays if the video
// can't play, and the round button on its corner pauses it for the rest of the visit.
(() => {
  const link = document.querySelector("[data-walkthrough]");
  const toggle = document.querySelector("[data-walk-toggle]");
  if (!link || !("IntersectionObserver" in window)) return;
  const STORE = "autoclipper-walkthrough-paused";
  let stopped = false;
  try {
    stopped = sessionStorage.getItem(STORE) === "1";
  } catch {
    // Storage can be blocked; the button still works for this page view.
  }
  let video = null;
  let failed = false;
  let visible = false;

  const showToggle = () => {
    if (!toggle) return;
    toggle.hidden = reduceMotion.matches || failed;
    toggle.toggleAttribute("data-paused", stopped);
    toggle.setAttribute("aria-label", stopped ? "Play the walkthrough" : "Pause the walkthrough");
  };
  const make = () => {
    const base = link.dataset.walkthrough;
    const probe = document.createElement("video");
    const webm = probe.canPlayType('video/webm; codecs="vp9"');
    video = document.createElement("video");
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.loop = true;
    video.preload = "auto";
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("aria-hidden", "true");
    video.tabIndex = -1;
    video.disablePictureInPicture = true;
    video.src = `${base}.${webm ? "webm" : "mp4"}`;
    video.addEventListener("playing", () => {
      video.classList.add("is-playing");
      showToggle();
    });
    video.addEventListener("error", () => {
      failed = true;
      video.remove();
      showToggle();
    });
    link.append(video);
  };
  const sync = () => {
    if (failed) return;
    if (visible && !stopped && !reduceMotion.matches && document.visibilityState === "visible") {
      if (!video) make();
      video.play().catch(() => {});
    } else if (video && !video.paused) {
      video.pause();
    }
  };

  new IntersectionObserver(
    (entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      sync();
    },
    { threshold: 0.35 },
  ).observe(link);
  document.addEventListener("visibilitychange", sync);
  if (stopped && !reduceMotion.matches) showToggle();
  toggle?.addEventListener("click", () => {
    stopped = !stopped;
    try {
      sessionStorage.setItem(STORE, stopped ? "1" : "0");
    } catch {
      // Not remembered across reloads; the walkthrough still pauses.
    }
    showToggle();
    sync();
  });
  reduceMotion.addEventListener("change", () => {
    if (reduceMotion.matches) {
      video?.classList.remove("is-playing");
      if (toggle) toggle.hidden = true;
    } else if (stopped) {
      showToggle();
    }
    sync();
  });
})();
