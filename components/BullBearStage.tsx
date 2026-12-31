"use client";

import { useEffect, useRef, useState } from "react";
import type { Arena } from "@/components/bullBear/arena";
import { gainChart, STAGE_HEIGHT } from "@/lib/gainBars";

/** Times the stage is built again after the browser takes its context back. */
const RETRIES = 3;

/**
 * The bull and the bear over the month's daily gains.
 *
 * A picture first and a scene second. The still pair and flat bars are in the
 * page as it arrives, so there is never a hole where the drawing goes; the
 * live one is fetched after that and fades in over it. Where it cannot run —
 * no WebGL, or the download failed — the picture is simply what stays.
 */
export default function BullBearStage({
  share,
  gains,
}: {
  /** How much of today's movement was up, 0 to 1. */
  share: number;
  /** One figure a session, oldest first; the last is today's. */
  gains: number[];
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const arena = useRef<Arena | null>(null);
  const latest = useRef({ share, gains });
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    latest.current = { share, gains };
    arena.current?.update(share, gains);
  }, [share, gains]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let gone = false;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const rebuild = () => {
      if (gone) return;
      setReady(false);
      setAttempt((n) => n + 1);
    };

    async function build(on: HTMLCanvasElement) {
      try {
        const { createArena } = await import("@/components/bullBear/arena");
        if (gone) return;
        const made = await createArena(on, {
          ...latest.current,
          still: calm.matches,
          onLost: () => {
            if (attempt < RETRIES) rebuild();
            else setReady(false);
          },
        });
        if (gone) {
          made.dispose();
          return;
        }
        arena.current = made;
        made.enter();
        setReady(true);
      } catch {
        // The picture underneath is the whole of the fallback.
      }
    }

    void build(element);
    calm.addEventListener("change", rebuild);
    return () => {
      gone = true;
      calm.removeEventListener("change", rebuild);
      arena.current?.dispose();
      arena.current = null;
    };
  }, [attempt]);

  // Percentages of the card rather than pixels: this is drawn on the server,
  // which does not know how wide it will be. Worked out for a phone, which is
  // what nearly every reader of it is holding.
  const chart = gainChart(gains, 358);
  const down = (px: number) => `${(px / STAGE_HEIGHT) * 100}%`;
  const across = (px: number) =>
    `calc(${chart.left}px + (100% - ${2 * chart.left}px) * ${(px - chart.left) / (chart.right - chart.left)})`;

  return (
    <div
      role="img"
      aria-label={`Бух өнөөдрийн өсөлтийг, баавгай уналтыг илэрхийлнэ. Өсөлтийн эзлэх хувь ${Math.round(share * 100)}%. Ард нь сүүлийн 30 хоногийн өдөр бүрийн ашиг, алдагдлын багана.`}
      className="relative h-[197px] lg:h-[286px]"
    >
      <div
        className={`absolute inset-0 transition-opacity duration-300 ${ready ? "opacity-0" : "opacity-100"}`}
      >
        <div
          className="absolute h-px bg-[#5f8d78]"
          style={{ left: chart.left, right: chart.left, top: down(chart.zero) }}
        />
        {chart.bars.map((bar, i) => {
          const today = i === chart.bars.length - 1;
          const colour = bar.rose
            ? today ? "bg-[#1fd883]" : "bg-[#17814f]"
            : today ? "bg-[#e0434a]" : "bg-[#93303a]";
          return (
            <div
              key={i}
              className={`absolute ${colour}`}
              style={{
                left: across(bar.x),
                width: `calc((100% - ${2 * chart.left}px) * ${bar.width / (chart.right - chart.left)})`,
                top: down(bar.y),
                height: down(bar.height),
              }}
            />
          );
        })}
        {/* eslint-disable-next-line @next/next/no-img-element -- already the size it is shown at, and the optimiser would add a request in front of the first paint */}
        <img
          src="/3d/bull-bear.webp"
          alt=""
          width={358}
          height={286}
          className="absolute bottom-0 left-1/2 h-auto w-[272px] max-w-none -translate-x-1/2 lg:w-[358px]"
        />
      </div>
      {/* A new element each time: a canvas whose context was given up does
          not get another. */}
      <canvas
        key={attempt}
        ref={canvas}
        className={`absolute inset-0 size-full cursor-grab touch-pan-y transition-opacity duration-300 ${ready ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
}
