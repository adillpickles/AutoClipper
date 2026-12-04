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
