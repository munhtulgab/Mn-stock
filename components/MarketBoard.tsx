"use client";

import Link from "next/link";
import LiveDot from "./LiveDot";
import Num, { Delta, Pct } from "./Num";
import Section from "./Section";
import Sparkline from "./Sparkline";
import StockAvatar from "./StockAvatar";
import { useMarketBoard } from "./useMarketBoard";
import type { BoardMover, MarketBoard } from "@/lib/marketBoardView";

/**
 * The parts of the home page that move while the exchange is trading.
 *
 * They were drawn once, with the page, so a page left open for ten minutes
 * was ten minutes behind the exchange's own. Both sections now read one poll:
 * see {@link useMarketBoard}.
 */

export function IndexCards({ initial }: { initial: MarketBoard }) {
  const { indices, marketOpen } = useMarketBoard(initial);
  if (indices.length === 0) return null;

  return (
    <div className="lg:col-span-2 grid grid-cols-3 gap-2 lg:gap-4">
      {indices.map((idx) => (
        <div
          key={idx.key}
          className="rounded-2xl bg-app-card border border-app-border p-3 flex flex-col items-center gap-2"
        >
          {/* The pulse means the level is moving, so it is shown only while
              the exchange says it is in session.

              `live` on its own does not mean that. It says the running level
              was fetched rather than read out of the stored series, and the
              feed answers with the last close all evening and all weekend —
              so the dot pulsed around the clock over a figure that had not
              changed since Friday. The exchange's own status settles it;
              guessing from the clock would be wrong on a holiday or a
              half-day.

              Shown only on a plain `true`. Unknown — the status endpoint
              unreachable — is not a session, and a claim the app cannot back
              is worse than a missing dot. */}
          <div className="flex items-center gap-1.5 text-xs font-semibold text-app-text leading-none">
            {idx.live && marketOpen === true && <LiveDot />}
            <span className="truncate">{idx.label}</span>
          </div>
          {/* Full width of the card, so the trend line is inset the same
              amount on both sides as the figures under it. */}
          <div className="w-full">
            <Sparkline
              data={idx.sparkline}
              positive={(idx.changePct ?? 0) >= 0}
              width={92}
              height={26}
              fill
            />
          </div>
          <div className="flex items-baseline justify-between gap-1 w-full text-[11px] leading-none">
            <span className="text-app-muted">
              <Num value={idx.value} digits={2} />
            </span>
            <span>
              <Pct value={idx.changePct} />
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * One side of the board, with the in-session dot on the heading once for the
 * whole row: everything on it traded today, so a dot per card said the same
 * thing ten times over. The hour beside the date is the feed's newest entry.
 */
export function Movers({
  initial,
  side,
  title,
  action,
}: {
  initial: MarketBoard;
  side: "gainers" | "losers";
  title: string;
  action?: { href: string; label: string };
}) {
  const board = useMarketBoard(initial);
  return (
    <Section
      title={title}
      leading={board.marketOpen === true ? <LiveDot /> : undefined}
      note={[board.session, board.at].filter(Boolean).join(" ") || null}
      action={action}
      className="lg:col-span-2"
    >
      <MoverList rows={board[side]} />
    </Section>
  );
}

/**
 * A row of mover cards.
 *
 * The move is there twice, on purpose: in tögrög beside the ticker and in
 * percent beside the price. +14.98% says how hard a stock moved and +525₮
 * what that came to a share, and a reader comparing a 4,000₮ stock with a
 * 17₮ one needs both.
 */
function MoverList({ rows }: { rows: BoardMover[] }) {
  if (rows.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-app-border p-5 text-center text-sm text-app-muted">
        Арилжааны мэдээлэл алга.
      </div>
    );
  }
  return (
    <div className="flex gap-3 overflow-x-auto -mx-4 px-4 lg:mx-0 lg:px-0 lg:grid lg:grid-cols-5 lg:overflow-visible">
      {rows.map((r) => (
        <Link
          key={r.symbol}
          href={`/stock/${r.symbol}`}
          className="shrink-0 w-44 lg:w-auto rounded-2xl border border-app-border bg-app-card p-3"
        >
          <div className="flex items-center gap-1.5">
            <StockAvatar symbol={r.symbol} size={18} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 truncate text-sm font-semibold text-app-text leading-tight">
                  {r.symbol}
                </span>
                <span className="ml-auto shrink-0 text-[11px] tabular-nums leading-tight">
                  <Delta value={r.change} />
                </span>
              </div>
              <div className="text-[10px] text-app-muted truncate leading-tight">
                {r.name}
              </div>
            </div>
          </div>
          <div className="my-1.5">
            <Sparkline
              data={r.sparkline}
              positive={(r.changePct ?? 0) >= 0}
              width={104}
              height={28}
              fill
            />
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs text-app-text">
              <Num value={r.price ?? 0} digits={2} suffix="₮" />
            </span>
            <span className="text-xs">
              <Pct value={r.changePct} />
            </span>
          </div>
        </Link>
      ))}
    </div>
  );
}
