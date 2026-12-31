"use client";

import { useState } from "react";
import Num, { splitFigure } from "@/components/Num";
import BullBearStage from "@/components/BullBearStage";
import { EyeIcon } from "@/components/icons";

/**
 * The size the total is set in, by how many characters it runs to.
 *
 * Held to the width of the phone as well as to a ceiling: a size that suits
 * seven digits on a 390px screen would, on a 320px one or with three more
 * digits, run out of the card.
 */
function totalSize(whole: string): string {
  if (whole.length <= 9) return "text-[min(34px,9.6vw)] lg:text-[43px]";
  if (whole.length <= 11) return "text-[min(31px,8.6vw)] lg:text-[37px]";
  return "text-[min(27px,7.4vw)] lg:text-[30px]";
}

/**
 * What the portfolio is worth, over the bull and the bear fighting for it.
 *
 * Its own dark ground in both themes: it is a stage with a light on it, and
 * a white one has nothing to light.
 *
 * Seven tenths of the height on anything narrower than a laptop. At full size
 * it took more than half of a phone, and the indices and the holdings under
 * it are what the page is opened for next.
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
      <div className="px-5 pt-3 lg:pt-4">
        <div className="flex items-center justify-between">
          <div className="text-[13px] leading-5 text-[#b4d6c5] lg:text-sm">Багцын үнэ цэнэ</div>
          <button
            type="button"
            onClick={() => setHidden((v) => !v)}
            aria-label={hidden ? "Үнэ цэнийг харуулах" : "Үнэ цэнийг нуух"}
            className="-my-3 -mr-3 grid lg:-my-2 size-11 place-items-center text-[#b4d6c5] transition-colors hover:text-white"
          >
            <EyeIcon off={hidden} />
          </button>
        </div>

        <div
          className={`flex h-9 items-baseline justify-center whitespace-nowrap font-medium leading-9 tracking-[-0.035em] tabular-nums lg:mt-0.5 lg:h-12 lg:leading-[48px] ${totalSize(whole)}`}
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

        <div className="mt-0.5 flex h-[22px] items-baseline justify-between lg:mt-1 lg:h-6 gap-3 whitespace-nowrap">
          <span className={`text-[15px] lg:text-base ${todayGain >= 0 ? "text-[#4be39b]" : "text-[#ffa3a6]"}`}>
            {hidden ? "••••" : <Num value={todayGain} digits={2} suffix="₮" showSign />}
          </span>
          <span className="text-[13px] text-[#b4d6c5] lg:text-sm">
            {todayGainPct !== null && <Num value={todayGainPct} digits={2} suffix="%" showSign />}{" "}
            өнөөдөр
          </span>
        </div>
      </div>

      <div className="mt-1 lg:mt-2.5">
        <BullBearStage share={share} gains={gains} />
      </div>
    </div>
  );
}
