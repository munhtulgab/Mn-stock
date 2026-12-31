"use client";

import { useState } from "react";
import Num, { splitFigure } from "@/components/Num";
import BullBearStage from "@/components/BullBearStage";
import { EyeIcon } from "@/components/icons";

/**
 * The size the total is set in, by how many characters it runs to.
 *
 * Held to the width of the phone as well as to a ceiling: seven digits fill
 * the line on a 390px screen, and the same size on a 320px one, or with two
 * more digits, would run out of the card.
 */
function totalSize(whole: string): string {
  if (whole.length <= 9) return "min(43px, 11.4vw)";
  if (whole.length <= 11) return "min(37px, 9.6vw)";
  return "min(30px, 7.8vw)";
}

/**
 * What the portfolio is worth, over the bull and the bear fighting for it.
 *
 * Its own dark ground in both themes: it is a stage with a light on it, and
 * a white one has nothing to light.
 */
export default function PortfolioValueCard({
  totalValue,
  todayGain,
  todayGainPct,
  share,
  gains,
}: {
  totalValue: number;
  todayGain: number;
  todayGainPct: number | null;
  /** How much of today's movement was up, 0 to 1. */
  share: number;
  /** The month's daily gains, oldest first, today's last. */
  gains: number[];
}) {
  const [hidden, setHidden] = useState(false);
  const { whole, frac } = splitFigure(totalValue, 2);

  return (
    <div className="lg:col-span-2 overflow-hidden rounded-3xl bg-[#06301f] text-white">
      <div className="px-5 pt-4">
        <div className="flex items-center justify-between">
          <div className="text-sm text-[#b4d6c5]">Багцын үнэ цэнэ</div>
          <button
            type="button"
            onClick={() => setHidden((v) => !v)}
            aria-label={hidden ? "Үнэ цэнийг харуулах" : "Үнэ цэнийг нуух"}
            className="-my-2 -mr-3 grid size-11 place-items-center text-[#b4d6c5] transition-colors hover:text-white"
          >
            <EyeIcon off={hidden} />
          </button>
        </div>

        <div
          className="mt-0.5 flex h-12 items-baseline justify-center whitespace-nowrap font-medium leading-[48px] tracking-[-0.035em] tabular-nums"
          style={{ fontSize: totalSize(whole) }}
        >
          {hidden ? (
            "••••••"
          ) : (
            <>
              {totalValue < 0 && "-"}
              {whole}
              <span className="text-[0.6em] text-[#cfe6da]">{frac}</span>
            </>
          )}
          <span className="ml-[0.16em] text-[0.6em] text-[#cfe6da]">₮</span>
        </div>

        <div className="mt-1 flex items-baseline justify-between gap-3 whitespace-nowrap">
          <span className={`text-base ${todayGain >= 0 ? "text-[#4be39b]" : "text-[#ffa3a6]"}`}>
            {hidden ? "••••" : <Num value={todayGain} digits={2} suffix="₮" showSign />}
          </span>
          <span className="text-sm text-[#b4d6c5]">
            {todayGainPct !== null && <Num value={todayGainPct} digits={2} suffix="%" showSign />}{" "}
            өнөөдөр
          </span>
        </div>
      </div>

      <div className="mt-2.5">
        <BullBearStage share={share} gains={gains} />
      </div>
    </div>
  );
}
