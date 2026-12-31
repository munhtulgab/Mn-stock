import type { Db } from "mongodb";
import type { PricePoint, Transaction } from "@/lib/types";
import { shiftDays, ulaanbaatarDay } from "@/lib/day";

/**
 * What the portfolio gained or lost on each session of the last month.
 *
 * Worked out from the closes and the orders rather than recorded as it
 * happened: nothing here stored a daily valuation, and a statement imported
 * tonight has to be able to say what last Tuesday was.
 */

/** How far back the card looks, the latest session included. */
export const GAIN_DAYS = 30;

/** Closes read from before the window, so its first day has one to move from. */
const LEAD_DAYS = 45;

export interface DayGain {
  /** `YYYY-MM-DD`, a session. */
  date: string;
  gain: number;
}

export interface GainTrade {
  companyCode: number;
  /** `YYYY-MM-DD` in Ulaanbaatar. */
  date: string;
  side: "BUY" | "SELL";
  quantity: number;
  /** What was paid or received, commission included. */
  total: number;
}

export type GainClose = Pick<PricePoint, "companyCode" | "date" | "close" | "previousClose">;

/**
 * Each session's gain: what the shares were worth at its close, less what
 * they were worth at the close before, less the money put in, plus the money
 * taken out.
 *
 * Buying is therefore not a gain and selling not a loss — only what the
 * order cost over the close it was made on, commission and all.
 */
export function dailyGains({
  held,
  trades,
  closes,
  from,
}: {
  /** Shares held now, by company code. */
  held: Map<number, number>;
  /** Every order on or after `from`. */
  trades: GainTrade[];
  /** Closes in and before the window, in any order. */
  closes: GainClose[];
  /** First day of the window, `YYYY-MM-DD`. */
  from: string;
}): DayGain[] {
  const codes = new Set([...held.keys(), ...trades.map((t) => t.companyCode)]);
  const byCode = new Map<number, GainClose[]>();
  for (const row of closes) {
    if (!codes.has(row.companyCode) || !(row.close > 0)) continue;
    const rows = byCode.get(row.companyCode);
    if (rows) rows.push(row);
    else byCode.set(row.companyCode, [row]);
  }

  const gains = new Map<string, number>();
  for (const { date } of closes) if (date >= from) gains.set(date, 0);

  for (const code of codes) {
    const rows = (byCode.get(code) ?? []).sort((a, b) => a.date.localeCompare(b.date));
    // Never traded on the board: owned, and worth nothing that can be stated.
    if (rows.length === 0) continue;
    const mine = trades.filter((t) => t.companyCode === code && t.date >= from);

    // Walked back from what is held now, because that is the figure the rest
    // of the page is valued on; the orders say how it came to be.
    let quantity = held.get(code) ?? 0;
    for (const t of mine) quantity += t.side === "BUY" ? -t.quantity : t.quantity;
    // An order entered by hand can leave the history short of the holding.
    quantity = Math.max(0, quantity);

    let next = 0;
    let close: number | null = null;
    while (next < rows.length && rows[next].date < from) close = rows[next++].close;

    const days = new Set<string>([
      ...rows.filter((r) => r.date >= from).map((r) => r.date),
      ...mine.map((t) => t.date),
    ]);
    for (const date of [...days].sort()) {
      let before = close;
      if (rows[next]?.date === date) {
        const row = rows[next++];
        before ??= row.previousClose > 0 ? row.previousClose : row.close;
        close = row.close;
      }
      // An order before the first close on file has nothing to be valued at.
      if (close === null) continue;
      before ??= close;

      let after = quantity;
      let paid = 0;
      for (const t of mine) {
        if (t.date !== date) continue;
        after += t.side === "BUY" ? t.quantity : -t.quantity;
        paid += t.side === "BUY" ? t.total : -t.total;
      }
      after = Math.max(0, after);
      const gain = after * close - quantity * before - paid;
      gains.set(date, (gains.get(date) ?? 0) + gain);
      quantity = after;
    }
  }

  return [...gains.entries()]
    .map(([date, gain]) => ({ date, gain }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The month with its latest session as the card states it.
 *
 * The running session's close is not on file until it is over, and the figure
 * beside the chart is measured on running prices — so the last bar is that
 * figure, and the two can never disagree.
 */
export function endingWith(
  days: DayGain[],
  session: string | null,
  todayGain: number,
): DayGain[] {
  const last = session ?? days[days.length - 1]?.date;
  if (!last) return [];
  const from = shiftDays(last, 1 - GAIN_DAYS);
  return [
    ...days.filter((d) => d.date >= from && d.date < last),
    { date: last, gain: todayGain },
  ];
}

export async function getDailyGains(
  db: Db,
  userId: string,
  holdings: { companyCode: number; quantity: number }[],
): Promise<DayGain[]> {
  // A little further than the month, so a weekend between now and the last
  // session does not take days off its far end.
  const from = shiftDays(ulaanbaatarDay(new Date()), -(GAIN_DAYS + 10));
  const orders = await db
    .collection<Transaction>("transactions")
    .find(
      { userId, createdAt: { $gte: new Date(`${shiftDays(from, -1)}T00:00:00Z`) } },
      { projection: { companyCode: 1, createdAt: 1, side: 1, quantity: 1, total: 1 } },
    )
    .toArray();
  const trades = orders
    .map((o) => ({
      companyCode: o.companyCode,
      date: ulaanbaatarDay(o.createdAt),
      side: o.side,
      quantity: o.quantity,
      total: o.total,
    }))
    .filter((t) => t.date >= from);

  const held = new Map(holdings.map((h) => [h.companyCode, h.quantity]));
  const codes = [...new Set([...held.keys(), ...trades.map((t) => t.companyCode)])];
  if (codes.length === 0) return [];
  const closes = await db
    .collection<PricePoint>("prices")
    .find(
      { companyCode: { $in: codes }, date: { $gte: shiftDays(from, -LEAD_DAYS) } },
      { projection: { companyCode: 1, date: 1, close: 1, previousClose: 1 } },
    )
    .toArray();
  return dailyGains({ held, trades, closes, from });
}
