"use client";

import { useEffect, useRef, useState } from "react";

import { BrandMark } from "@/components/ui/icons";

/** How long each line stays, after a breath on the empty window (as on packaging/setup.html). */
const PAUSE_MS = 500;
const HI_MS = 2300;
const WELCOME_MS = 2900;

const LINE =
  "col-start-1 row-start-1 flex flex-col items-center font-semibold tracking-[-0.035em] text-ink-primary transition-[opacity,translate]";
const SHOWN = "opacity-100 duration-700 delay-300 ease-out";
const HIDDEN = "opacity-0 motion-safe:translate-y-3.5 duration-450 ease-in";

/** "Hi.", then "Welcome to AutoClipper.", then `onDone`. Moves on by itself. */
export function Greeting({
  titleId,
  onDone,
}: {
  titleId: string;
  onDone: () => void;
}) {
  const [line, setLine] = useState<"none" | "hi" | "welcome">("none");
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);

  useEffect(() => {
    const timers = [
      window.setTimeout(() => setLine("hi"), PAUSE_MS),
      window.setTimeout(() => setLine("welcome"), PAUSE_MS + HI_MS),
      window.setTimeout(() => done.current(), PAUSE_MS + HI_MS + WELCOME_MS),
    ];
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, []);

  return (
    <div className="grid place-items-center text-center">
      <p
        aria-hidden="true"
        className={`${LINE} text-[clamp(4.5rem,13vmin,9rem)] leading-[1.08] ${line === "hi" ? SHOWN : HIDDEN}`}
      >
        Hi.
      </p>
      <h2
        id={titleId}
        aria-hidden={line !== "welcome"}
        className={`${LINE} text-[clamp(2.5rem,7.4vmin,5rem)] leading-[1.08] text-balance ${line === "welcome" ? SHOWN : HIDDEN}`}
      >
        <BrandMark className="mb-[clamp(1.5rem,4vmin,2.5rem)] size-[clamp(3.5rem,9vmin,5.5rem)]" />
        Welcome to AutoClipper.
      </h2>
      <p role="status" className="sr-only">
        {line === "hi"
          ? "Hi."
          : line === "welcome"
            ? "Welcome to AutoClipper."
            : ""}
      </p>
    </div>
  );
}
