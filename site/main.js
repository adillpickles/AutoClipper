// Copy buttons for the setup commands. The page works without JavaScript; the
// buttons stay hidden unless the Clipboard API is available.
(() => {
  if (!navigator.clipboard) return;
  for (const button of document.querySelectorAll("[data-copy]")) {
    const code = button.parentElement.querySelector("code");
    if (!code) continue;
    button.hidden = false;
    button.setAttribute("aria-label", `Copy command: ${code.textContent.split("\n")[0]}`);
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent.trim());
        button.textContent = "Copied";
        button.dataset.done = "";
      } catch {
        button.textContent = "Select and copy";
      }
      setTimeout(() => {
        button.textContent = "Copy";
        delete button.dataset.done;
      }, 1800);
    });
  }
})();

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// Hero headline: cycle the last words every 2.5 s while the headline is on screen and the tab is
// visible. It holds still while a mouse is over it, and never moves with reduced motion. The
// markup already shows the first phrase, so without JavaScript it's a plain headline.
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
  let hovered = false;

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
    !reduceMotion.matches && onScreen && !hovered && document.visibilityState === "visible";
  const schedule = () => {
    clearTimeout(timer);
    timer = 0;
    if (!running()) return;
    timer = setTimeout(() => {
      show((index + 1) % words.length);
      schedule();
    }, INTERVAL);
  };

  heading.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse") return;
    hovered = true;
    schedule();
  });
  heading.addEventListener("pointerleave", () => {
    hovered = false;
    schedule();
  });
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
    ".demo",
    ".try-shot",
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
    if (visible && !reduce.matches && !pausedByUser) {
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
  reduce.addEventListener("change", sync);
})();
