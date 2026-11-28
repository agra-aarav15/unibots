import type { CSSProperties, ReactNode } from "react";
import { Fragment, useEffect, useRef, useState } from "react";
import { cn } from "./lib/utils.js";

/**
 * Motion for the product's own reveal beats: a section fades up once as it enters view, a line of
 * text arrives word by word, and a card carries a soft light that follows the pointer. All three
 * are CSS transitions driven by one prop each, so they cost no dependency and turn themselves off
 * under `prefers-reduced-motion`.
 */

function useRevealed(delayMs?: number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof IntersectionObserver === "undefined") {
      setShown(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setShown(true);
        observer.disconnect();
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.05 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const style =
    delayMs && delayMs > 0
      ? ({ "--unibot-reveal-delay": `${delayMs}ms` } as CSSProperties)
      : undefined;
  return { ref, shown, style };
}

/** A block that fades up once, the first time any part of it reaches the viewport. */
export function Reveal({
  children,
  className,
  delay = 0,
  as: Tag = "div",
}: {
  children: ReactNode;
  className?: string;
  /** Milliseconds before this block starts, for a staggered group. */
  delay?: number;
  as?: "div" | "section" | "li";
}) {
  const { ref, shown, style } = useRevealed(delay);
  return (
    <Tag
      ref={ref as never}
      data-reveal={shown ? "shown" : "hidden"}
      style={style}
      className={cn("unibot-reveal", className)}
    >
      {children}
    </Tag>
  );
}

/**
 * A line of text that arrives word by word. The words are plain text in the DOM, so selection,
 * translation and screen readers see one sentence rather than fragments.
 */
export function BlurText({
  text,
  className,
  delay = 0,
  step = 45,
}: {
  text: string;
  className?: string;
  /** Milliseconds before the first word arrives. */
  delay?: number;
  /** Milliseconds between words. */
  step?: number;
}) {
  const { ref, shown } = useRevealed();
  const words = text.split(/\s+/).filter(Boolean);
  return (
    <span ref={ref as never} data-reveal={shown ? "shown" : "hidden"} className={className}>
      {words.map((word, index) => (
        // The space sits outside the animated word: a trailing space inside an inline-block
        // collapses at the end of its box, which would run the words together.
        <Fragment key={`${index}-${word}`}>
          <span
            className="unibot-blurtext-word"
            style={{ "--unibot-word-delay": `${delay + index * step}ms` } as CSSProperties}
          >
            {word}
          </span>{" "}
        </Fragment>
      ))}
    </span>
  );
}

/** A card whose surface catches a soft light under the pointer. */
export function SpotlightCard({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <div
      ref={ref}
      onPointerMove={(event) => {
        const node = ref.current;
        if (!node) return;
        const rect = node.getBoundingClientRect();
        node.style.setProperty("--unibot-spot-x", `${event.clientX - rect.left}px`);
        node.style.setProperty("--unibot-spot-y", `${event.clientY - rect.top}px`);
        node.dataset.spotlight = "on";
      }}
      onPointerLeave={() => {
        const node = ref.current;
        if (node) delete node.dataset.spotlight;
      }}
      className={cn("unibot-spotlight", className)}
    >
      {children}
    </div>
  );
}
