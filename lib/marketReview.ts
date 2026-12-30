import type { Db } from "mongodb";
import { fillIndexHistory, getIndexSeries, type IndexSeries } from "@/lib/indexHistory";
import { fetchLiveIndices, type LiveIndex } from "@/lib/marketinfo/indices";
import { INDEX_KEYS, type IndexKey } from "@/lib/mse/indices";
import {
  mondayOf,
  previousMonth,
  shiftDays,
  ulaanbaatarDay,
  weekdayIndex,
} from "@/lib/day";
import type { PricePoint, Security } from "@/lib/types";
import { fetchLiveQuotes, type LiveQuote } from "@/lib/marketinfo/quotes";

/**
 * What the market did over the last session, over a week and over a month.
 *
 * The periods are the calendar's, not a rolling count of days: the week is
 * the one the exchange publishes its own review of, and "өнгөрсөн сар" is
 * last month rather than the last thirty days.
 *
 * The exchange publishes a daily and a weekly trading report as articles and
 * nothing monthly at all, so all three are worked out here from the closes
 * the app already stores — which also means they are the same figures the
 * rest of the app shows, rather than a second opinion about the same days.
 *
 * A period's change for a security is measured from the last close before it
 * opened, so a week that began on a Monday is measured from Friday's close
 * and not from Monday's own. That close is the one the exchange states with
 * the first session inside the period; the store's own last close stands in
 * where it states none, and the first close in the period where there is
 * neither — a listing that first traded inside it.
 */

export interface ReviewMover {
  symbol: string;
  name: string;
  from: number;
  to: number;
  changePct: number;
}

export interface ReviewIndex {
  label: string;
  from: number;
  to: number;
  changePct: number;
}

export interface MarketReview {
  /** Session dates the review covers. */
  from: string;
  to: string;
  /** Trading days the exchange actually held in the window. */
  sessions: number;
  /** Securities that changed hands at least once. */
  traded: number;
  /** Total turnover in tugriks. */
  turnover: number;
  gainers: ReviewMover[];
  losers: ReviewMover[];
  indices: ReviewIndex[];
  /**
   * The period's last weekday, set where the closes held stop well short of
   * it. The figures are then for part of the period and the card says so.
   */
  cutShortOf?: string;
  /**
   * Set where no company's close is held for any of it. The indices are then
   * all there is to say, and the counts and the movers are left empty.
   */
  indicesOnly?: boolean;
}

/**
 * A period written as the exchange writes one: "2026.08.03-2026.08.07".
 *
 * Dots rather than dashes between the parts, because a dash is already
 * doing the work of separating the two dates and "2026-08-03-2026-08-07"
 * is unreadable.
 */
function dotted(date: string): string {
  return date.replaceAll("-", ".");
}

/**
 * The app's own weekly summary, named as a story rather than as a panel.
 *
 * "7 хоногийн зах зээлийн тойм" is a heading — it says what kind of thing
 * this is and nothing about which week. Once the summary sits in the feed
 * beside the exchange's own reports it needs to say which five days it
 * covers, the way every dated report around it does.
 */
export function weeklyReviewTitle(review: MarketReview): string {
  return `Долоо хоногийн тойм (${dotted(review.from)}-${dotted(review.to)})`;
}

export interface MarketReviews {
  /** The last session on its own, measured against the one before it. */
  day: MarketReview | null;
  week: MarketReview | null;
  month: MarketReview | null;
}

/** How many movers each side of a review names. */
const TOP = 3;

const SNAPSHOT_KEY = "marketReviews";
const CACHE_MS = 30 * 60 * 1000;
/** Bump when the stored shape changes so old rows are rebuilt, not served. */
const SCHEMA_VERSION = 12;

interface ReviewSnapshot {
  key: string;
  schemaVersion?: number;
  reviews: MarketReviews;
  /** The week these were built for; a different one is a different review. */
  weekOf?: string;
  computedAt: Date;
}

type Close = {
  date: string;
  close: number;
  turnover: number;
  /** The close before this one, as the exchange states it beside the session. */
  previousClose?: number | null;
};

/**
 * What a period's move is measured from.
 *
 * The exchange's own previous close first, not the last one stored: the two
 * are the same while the store is whole, and when it is not the stored one is
 * from before the gap. With five weeks missing, the card for 28 December 2026
 * gave MCH a day of +31.45%: its move since the last close held, not since
 * the session before.
 */
function baseOf(inside: Close[], before: Close | undefined): number {
  const stated = inside[0].previousClose;
  if (stated && stated > 0) return stated;
  return before?.close ?? inside[0].close;
}

/**
 * Weekdays a period may be missing at its end before it counts as cut short.
 * Three is the longest holiday the exchange takes.
 */
const HOLIDAY_WEEKDAYS = 3;

/** The period's last weekday, where the sessions held stop well short of it. */
function cutShortOf(last: string, to: string): string | undefined {
  let end = to;
  while (weekdayIndex(end) > 4) end = shiftDays(end, -1);
  let missing = 0;
  for (let day = shiftDays(last, 1); day <= end; day = shiftDays(day, 1)) {
    if (weekdayIndex(day) <= 4) missing++;
  }
  return missing > HOLIDAY_WEEKDAYS ? end : undefined;
}

function buildReview(
  byCompany: Map<number, Close[]>,
  names: Map<number, Security>,
  from: string,
  to: string,
  indices: ReviewIndex[],
): MarketReview | null {
  const sessions = new Set<string>();
  const movers: ReviewMover[] = [];
  let turnover = 0;
  let traded = 0;

  for (const [companyCode, series] of byCompany) {
    const inside = series.filter((p) => p.date >= from && p.date <= to);
    if (inside.length === 0) continue;

    traded++;
    for (const point of inside) {
      sessions.add(point.date);
      turnover += point.turnover || 0;
    }

    // The close the period is measured from: the last one before it opened.
    const before = series.filter((p) => p.date < from).at(-1);
    const base = baseOf(inside, before);
    const last = inside.at(-1)!.close;
    if (!(base > 0) || !(last > 0) || base === last) continue;

    // A move that rounds to +0.00% is not one of the period's biggest movers,
    // however few securities traded.
    const changePct = ((last - base) / base) * 100;
    if (Math.abs(changePct) < 0.005) continue;

    const security = names.get(companyCode);
    movers.push({
      symbol: security?.symbol ?? String(companyCode),
      name: security?.name ?? "",
      from: base,
      to: last,
      changePct,
    });
  }

  if (sessions.size === 0) return null;

  const sorted = [...movers].sort((a, b) => b.changePct - a.changePct);
  const last = [...sessions].sort().at(-1)!;
  const short = cutShortOf(last, to);
  return {
    from: [...sessions].sort()[0],
    to: last,
    ...(short ? { cutShortOf: short } : {}),
    sessions: sessions.size,
    traded,
    turnover,
    gainers: sorted.filter((m) => m.changePct > 0).slice(0, TOP),
    losers: sorted
      .filter((m) => m.changePct < 0)
      .slice(-TOP)
      .reverse(),
    indices,
  };
}

/**
 * A period known only by its indices: what the market did, without who did it.
 *
 * The indices' own history was got back for the weeks the exchange's pages
 * refused this app, and the companies' closes were not.
 */
function indexReview(
  series: IndexSeries,
  from: string,
  to: string,
  indices: ReviewIndex[],
): MarketReview | null {
  if (indices.length === 0) return null;
  const sessions = [
    ...new Set(
      INDEX_KEYS.flatMap(({ key }) => series[key] ?? [])
        .map((point) => point.date)
        .filter((date) => date >= from && date <= to),
    ),
  ].sort();
  if (sessions.length === 0) return null;
  return {
    from: sessions[0],
    to: sessions.at(-1)!,
    sessions: sessions.length,
    traded: 0,
    turnover: 0,
    gainers: [],
    losers: [],
    indices,
    indicesOnly: true,
  };
}

/**
 * The newest session held that is not today's.
 *
 * The day's card is about a finished session with a report to sit beside.
 * The exchange writes up a day's trading the morning after it, so the
 * article on the day's tab is always about the session before today — and a
 * card about today put two different days side by side under one heading:
 * the summary said 2026-08-13 while the report next to it said 2026-08-12.
 *
 * Today's prices are not lost by this. They are what the home and market
 * pages are for, and what a reader opens those for; this page is the
 * published record of sessions that have closed.
 *
 * It reads the sessions rather than counting back a day, so a Monday shows
 * Friday and the morning after a holiday shows the day before it.
 */
function lastSessionBefore(byCompany: Map<number, Close[]>, day: string): string | null {
  let latest: string | null = null;
  for (const series of byCompany.values()) {
    // Ascending, so the first one from the end that is early enough is this
    // company's newest before `day`.
    for (let i = series.length - 1; i >= 0; i--) {
      const date = series[i].date;
      if (date >= day) continue;
      if (!latest || date > latest) latest = date;
      break;
    }
  }
  return latest;
}

/**
 * The day's card, never moving back to an earlier session than the one
 * already shown.
 *
 * The exchange publishes a session to its open-data portal well after it
 * shuts — Friday 11 September was still absent from it seven hours after
 * the close, while the live feed had carried the session since 12:23 — so
 * the stored prices are routinely a session short at the tail, and the only
 * thing covering that gap is a live read made inside a page render.
 *
 * Before the market opens there is nothing covering it. The exchange's own
 * board is deliberately read only between ten and five on a weekday, so that
 * a weekend reader is not handed the last session dressed as a live one;
 * marketinfo is all that is left, and a render gives it three and a half
 * seconds. When it comes back empty on a cold instance the review is built
 * from a store that is a session short, and the card names the session
 * before the last one that closed. That is the morning reading that was
 * wrong, and it corrected itself later in the day — once the board could be
 * read again and the daily sync had caught the store up — which is what made
 * it look like a morning problem rather than a missing session.
 *
 * A closed session's figures do not change, so the answer built when the
 * feed was there stands. Forward always wins: this only refuses to go back.
 */
function furtherOn(
  stored: MarketReview | null | undefined,
  fresh: MarketReview | null,
): MarketReview | null {
  if (!stored) return fresh;
  if (!fresh) return stored;
  return fresh.to >= stored.to ? fresh : stored;
}

/**
 * The index histories with the feed's levels as their newest session.
 *
 * The feed states the close before alongside each level, and where the history
 * holds nothing earlier that close goes in ahead of it — dated to the day
 * before, which is all a move measured from it needs to know. Without that a
 * session at the start of the history would be measured from itself and read
 * as no move at all.
 */
function withLiveIndexLevels(
  series: IndexSeries,
  levels: Map<IndexKey, LiveIndex>,
): IndexSeries {
  const out: IndexSeries = { ...series };
  for (const { key, date, value, previousClose, high, low } of levels.values()) {
    if (!date || !(value > 0)) continue;
    const points = (out[key] ?? []).filter((point) => point.date !== date);
    if (points.some((point) => point.date > date)) continue;
    if (points.length === 0 && previousClose !== null && previousClose > 0) {
      points.push({
        date: shiftDays(date, -1),
        value: previousClose,
        high: previousClose,
        low: previousClose,
      });
    }
    out[key] = [...points, { date, value, high: high ?? value, low: low ?? value }];
  }
  return out;
}

/** Where each index stood either side of the window. */
function indexMoves(series: IndexSeries, from: string, to: string): ReviewIndex[] {
  return INDEX_KEYS.flatMap(({ key, label }) => {
    const points = series[key];
    if (!points || points.length === 0) return [];
    const inside = points.filter((p) => p.date >= from && p.date <= to);
    if (inside.length === 0) return [];
    // Without a level from before the window there is no move to state: one
    // measured from inside it would be part of the period under the name of
    // the whole.
    const before = points.filter((p) => p.date < from).at(-1);
    if (!before) return [];
    const base = before.value;
    // The window's own last point, not the newest one there is: a month that
    // closed in July did not end at today's level.
    const last = inside.at(-1)!.value;
    if (!(base > 0) || !(last > 0)) return [];
    return [
      { label, from: base, to: last, changePct: ((last - base) / base) * 100 },
    ];
  });
}

/**
 * Reads the stored reviews, rebuilding them when they have gone stale.
 *
 * `weekOf` is any date inside the week the weekly review should cover, for a
 * caller that wants a particular one. Without it the week is the calendar
 * week before this one — see `weekStart`.
 */
export async function getMarketReviews(
  db: Db,
  weekOf?: string,
): Promise<MarketReviews> {
  const snapshots = db.collection<ReviewSnapshot>("marketSnapshots");
  const cached = await snapshots.findOne({ key: SNAPSHOT_KEY });
  // The window is derived from the sessions held, so it can move when the
  // day does; keying on the day rebuilds it then rather than serving
  // yesterday's idea of which week this is.
  const week = weekOf ? mondayOf(weekOf) : ulaanbaatarDay(new Date());
  if (
    cached?.schemaVersion === SCHEMA_VERSION &&
    cached.weekOf === week &&
    Date.now() - cached.computedAt.getTime() < CACHE_MS
  ) {
    return cached.reviews;
  }

  try {
    // Asked for here rather than inside, so a feed that is down costs the
    // review nothing but the newest session.
    const live = await fetchLiveQuotes().catch(() => new Map<number, LiveQuote>());
    const built = await computeMarketReviews(db, weekOf, live);
    // Only the day's card is held this way. The week and the month are
    // calendar windows that closed long enough ago for the store to have
    // caught up with them, and holding those would keep a window from being
    // corrected rather than keep it from regressing.
    const reviews = { ...built, day: furtherOn(cached?.reviews?.day, built.day) };
    const without = (["day", "week", "month"] as const).filter(
      (period) => !reviews[period] || reviews[period].indicesOnly,
    );
    if (without.length > 0) {
      console.warn(`market review: no sessions held for the ${without.join(" or the ")}`);
    }
    await snapshots.updateOne(
      { key: SNAPSHOT_KEY },
      {
        $set: {
          key: SNAPSHOT_KEY,
          reviews,
          weekOf: week,
          computedAt: new Date(),
          schemaVersion: SCHEMA_VERSION,
        },
      },
      { upsert: true },
    );
    return reviews;
  } catch (err) {
    console.error("market review failed", err);
    return cached?.reviews ?? { day: null, week: null, month: null };
  }
}

/**
 * The Monday of the week a review covers.
 *
 * The calendar week before the one today falls in, which is what "өнгөрсөн
 * долоо хоног" says: on Saturday the 8th that is the 27th to the 31st, not
 * the week just finished. Two earlier versions of this got it wrong in
 * opposite directions — one anchored to the date on the exchange's own
 * weekly article, which is published during the week after and so lagged by
 * one; the other took the week the latest session fell in, which is the week
 * the label explicitly does not mean.
 *
 * It is the plain calendar rule now, and it needs nothing but the clock. The
 * exchange's own review of the same week sits beside it in the slider, and
 * that article covers these same five days.
 *
 * `weekOf` still overrides, for a caller that wants a particular week.
 */
function weekStart(weekOf?: string): string {
  if (weekOf) return mondayOf(weekOf);
  return shiftDays(mondayOf(ulaanbaatarDay(new Date())), -7);
}

async function computeMarketReviews(
  db: Db,
  weekOf?: string,
  /**
   * The exchange's running quotes, folded in as the newest session.
   *
   * Not for today's figures — no window here reaches today. It is for the
   * session before it: the exchange publishes a day's closes only after it
   * shuts, and the app's own price store fills in behind that on a
   * time-boxed cursor, so the store can still be a session short of what has
   * actually closed. Where the feed carries that session and the store does
   * not, this is what the day's card is built from.
   */
  live?: Map<number, LiveQuote>,
): Promise<MarketReviews> {
  const [newest] = await db
    .collection<PricePoint>("prices")
    .find({}, { projection: { _id: 0, date: 1 } })
    .sort({ date: -1 })
    .limit(1)
    .toArray();
  if (!newest) return { day: null, week: null, month: null };

  // The live session, where it is newer than anything stored.
  const liveRows: (Close & { companyCode: number })[] = [];
  let liveDate: string | null = null;
  for (const [companyCode, quote] of live ?? []) {
    const day = quote.at?.slice(0, 10);
    if (!day || quote.price === null || day <= newest.date) continue;
    liveRows.push({
      companyCode,
      date: day,
      close: quote.price,
      turnover: quote.turnover ?? 0,
      previousClose: quote.previousClose,
    });
    if (!liveDate || day > liveDate) liveDate = day;
  }

  const to = liveDate ?? newest.date;

  // Calendar periods rather than rolling windows: "өнгөрсөн сар" is July and
  // "өнгөрсөн долоо хоног" is the week before this one.
  const weekFrom = weekStart(weekOf);
  const weekTo = shiftDays(weekFrom, 6);
  const month = previousMonth(ulaanbaatarDay(new Date()));
  // Far enough back that the earliest window has a close before it to be
  // measured from, even across a long holiday.
  const window = shiftDays(month.from, -40);

  const [rows, securities] = await Promise.all([
    db
      .collection<PricePoint>("prices")
      .find(
        { date: { $gte: window, $lte: to } },
        {
          projection: {
            _id: 0,
            companyCode: 1,
            date: 1,
            close: 1,
            turnover: 1,
            previousClose: 1,
          },
        },
      )
      .sort({ date: 1 })
      .toArray(),
    db
      .collection<Security>("securities")
      .find({}, { projection: { _id: 0, companyCode: 1, symbol: 1, name: 1 } })
      .toArray(),
  ]);

  const byCompany = new Map<number, Close[]>();
  // Appended after the stored rows, which are read in date order, so each
  // company's series still ends on its newest close.
  for (const row of [...rows, ...liveRows]) {
    const series = byCompany.get(row.companyCode) ?? [];
    series.push({
      date: row.date,
      close: row.close,
      turnover: row.turnover,
      previousClose: row.previousClose,
    });
    byCompany.set(row.companyCode, series);
  }
  const names = new Map(securities.map((s) => [s.companyCode, s]));

  await fillIndexHistory(db).catch((err) => console.error("index history not filled", err));
  // One read of the index histories for all three windows: asking again is
  // another chance for an index to drop out, and the cards then disagree
  // about which indices exist.
  const [stored, levels] = await Promise.all([
    getIndexSeries(db).catch((err): IndexSeries => {
      console.error("index series unavailable for the review", err);
      return {};
    }),
    fetchLiveIndices().catch(() => new Map<IndexKey, LiveIndex>()),
  ]);
  // Reaching the same session the prices now do, so the day's card has its
  // three index tiles rather than nothing where they belong.
  const series = withLiveIndexLevels(stored, levels);

  // Not `to`: that is the newest session held, which during and after a
  // trading day is today's. See {@link lastSessionBefore}.
  const daySession = lastSessionBefore(byCompany, ulaanbaatarDay(new Date()));

  const weekIndices = indexMoves(series, weekFrom, weekTo);
  const monthIndices = indexMoves(series, month.from, month.to);

  return {
    // The session on its own: measured from the close before it, which is
    // what makes it the day's change rather than the day's level.
    day: daySession
      ? buildReview(
          byCompany,
          names,
          daySession,
          daySession,
          indexMoves(series, daySession, daySession),
        )
      : null,
    week:
      buildReview(byCompany, names, weekFrom, weekTo, weekIndices) ??
      indexReview(series, weekFrom, weekTo, weekIndices),
    month:
      buildReview(byCompany, names, month.from, month.to, monthIndices) ??
      indexReview(series, month.from, month.to, monthIndices),
  };
}

export const __testing = {
  lastSessionBefore,
  furtherOn,
  withLiveIndexLevels,
  indexMoves,
  buildReview,
  indexReview,
};
