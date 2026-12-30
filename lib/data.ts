import type { Db } from "mongodb";
import { computeRecommendation } from "@/lib/recommendation";
import { syncPricesForCompany } from "@/lib/sync";
import { fetchLiveQuotes, type LiveQuote } from "@/lib/marketinfo/quotes";
import { headingQuotesFor } from "@/lib/mse/quote";
import {
  getCompanySheet,
  laterClose,
  refreshCompanySheet,
  type CompanySheet,
} from "@/lib/companySheet";
import { amountFromPct, priorClose as sessionPriorClose, sessionChangePct } from "@/lib/priceChange";
import { ulaanbaatarDay } from "@/lib/day";
import { needsPriceRefresh } from "@/lib/priceFreshness";
import { liveCandle } from "@/lib/liveCandle";
import { buildCombinedSignals } from "@/lib/analysis/report";
import type { CombinedSignal } from "@/lib/analysis/signal";
import type { Financials, PricePoint, Recommendation, Security } from "@/lib/types";

const INDICATOR_WINDOW_DAYS = 400;
const SPARKLINE_POINTS = 20;
const SPARKLINE_WINDOW_DAYS = 30;

export interface DashboardRow {
  symbol: string;
  name: string;
  classification: Security["classification"];
  companyCode: number;
  lastPrice: number | null;
  lastDate: string | null;
  /**
   * Set where the price is from a session after `lastDate` whose own date is
   * not known: `lastDate` is then only the last one the history holds.
   */
  undated?: boolean;
  changePct: number | null;
  /**
   * The same move in tögrög. Optional because snapshots stored before it was
   * kept do not carry it — read it through {@link rowChange}, which works it
   * out from the percentage for those.
   */
  change?: number | null;
  volume: number | null;
  /**
   * The combined verdict, and null where it could not be built.
   *
   * Null rather than a second opinion. This field used to fall back to the
   * older single-company rule engine whenever the combined analysis was
   * missing, which meant a row — and the alert sent off the back of it —
   * could carry a verdict the company's own page never showed. TGI was
   * announced as АВАХ at 09:35 while its page read ХҮЛЭЭХ on a score of 2,
   * and forty-six other alerts went out in the same run.
   *
   * A row with nothing to say now says nothing, and the notifier skips it.
   */
  signal: Recommendation["signal"] | null;
  score: number | null;
  /** Recent closing prices, oldest first, for the dashboard-row mini chart. */
  sparkline: number[];
}

export interface StockDetail {
  security: Security;
  financials: Financials | null;
  priceHistory: PricePoint[];
  /** Every stored close, oldest first, for the chart's longer ranges. */
  fullHistory: { date: string; close: number }[];
  recommendation: Recommendation;
  marketMedianPe: number | null;
}

async function getLatestFinancialsByCompany(
  db: Db,
): Promise<Map<number, Financials>> {
  const rows = await db
    .collection<Financials>("financials")
    .aggregate<Financials>([
      { $sort: { companyCode: 1, year: -1, quarter: -1 } },
      {
        $group: {
          _id: "$companyCode",
          doc: { $first: "$$ROOT" },
        },
      },
      { $replaceRoot: { newRoot: "$doc" } },
    ])
    .toArray();
  return new Map(rows.map((r) => [r.companyCode, r]));
}

function getMarketMedianPe(financialsByCompany: Map<number, Financials>): number | null {
  const values = Array.from(financialsByCompany.values())
    .map((f) => f.pe)
    .filter((v): v is number => v !== null && v > 0 && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 0
    ? (values[mid - 1] + values[mid]) / 2
    : values[mid];
}

/**
 * Date and close for a company's whole stored history. Projected down to
 * two fields because the chart needs nothing else and a heavily traded
 * name carries thousands of rows.
 */
async function getFullPriceSeries(
  db: Db,
  companyCode: number,
): Promise<{ date: string; close: number }[]> {
  return db
    .collection<PricePoint>("prices")
    .find({ companyCode }, { projection: { _id: 0, date: 1, close: 1 } })
    .sort({ date: 1 })
    .toArray() as unknown as Promise<{ date: string; close: number }[]>;
}

async function getRecentPrices(
  db: Db,
  companyCode: number,
  limit = INDICATOR_WINDOW_DAYS,
): Promise<PricePoint[]> {
  const rows = await db
    .collection<PricePoint>("prices")
    .find({ companyCode })
    .sort({ date: -1 })
    .limit(limit)
    .toArray();
  return rows.reverse();
}

/**
 * Latest `limit` price points for every company in a single aggregation.
 *
 * Fetching these per-company means one Atlas round trip per listed security
 * (200+), which dominated page load time. `$topN` keeps the per-group slice on
 * the server so we transfer only what the indicators actually need.
 */
async function getRecentPricesForAll(
  db: Db,
  limit = INDICATOR_WINDOW_DAYS,
): Promise<Map<number, PricePoint[]>> {
  const groups = await db
    .collection<PricePoint>("prices")
    .aggregate<{ _id: number; prices: PricePoint[] }>(
      [
        {
          $group: {
            _id: "$companyCode",
            prices: {
              $topN: {
                n: limit,
                sortBy: { date: -1 },
                output: {
                  companyCode: "$companyCode",
                  date: "$date",
                  open: "$open",
                  close: "$close",
                  high: "$high",
                  low: "$low",
                  vwap: "$vwap",
                  volume: "$volume",
                  turnover: "$turnover",
                  trades: "$trades",
                  previousClose: "$previousClose",
                },
              },
            },
          },
        },
      ],
      { allowDiskUse: true },
    )
    .toArray();

  // $topN yields newest-first; indicators expect chronological order.
  return new Map(groups.map((g) => [g._id, g.prices.reverse()]));
}

/**
 * Closing prices for the mini trend line, bounded to the last
 * SPARKLINE_WINDOW_DAYS calendar days (not just the last N trades). Without
 * the calendar bound, a thinly-traded security's "last 20 prices" can be
 * its entire multi-year trading history rather than a recent trend.
 */
function recentSparkline(prices: PricePoint[]): number[] {
  if (prices.length === 0) return [];
  const cutoff = new Date(prices[prices.length - 1].date);
  cutoff.setUTCDate(cutoff.getUTCDate() - SPARKLINE_WINDOW_DAYS);
  const cutoffKey = cutoff.toISOString().slice(0, 10);
  const windowed = prices
    .filter((p) => p.date >= cutoffKey)
    .slice(-SPARKLINE_POINTS);
  // A row always has at least two raw price points once it has a change% at
  // all (that's what produces it), but for a thinly-traded security those
  // two trades can be further apart than the calendar window — which left
  // exactly the gainers/losers rows (the ones that just traded) with no line
  // to draw. Fall back to the plain last-N points rather than showing
  // nothing when the windowed slice is too sparse to plot.
  const source = windowed.length >= 2 ? windowed : prices.slice(-SPARKLINE_POINTS);
  return source.map((p) => p.close);
}

function buildRow(
  security: Security,
  prices: PricePoint[],
  /**
   * The company's combined verdict, from the same analysis its own page
   * shows — and the only thing this row will report. Absent where that
   * analysis could not be built.
   */
  combined: CombinedSignal | undefined,
  /** Every company's last price, for one that has traded since the history ends. */
  sheet: CompanySheet | null = null,
): DashboardRow {
  const last = prices.at(-1) ?? null;
  const prev = prices.length > 1 ? prices[prices.length - 2] : null;
  const later = laterClose(sheet, security.symbol, last);
  if (later) {
    return {
      symbol: security.symbol,
      name: security.name,
      classification: security.classification,
      companyCode: security.companyCode,
      lastPrice: later.price,
      lastDate: later.date ?? last?.date ?? null,
      undated: later.date === null,
      changePct: later.changePct,
      change: later.previousClose !== null ? later.price - later.previousClose : null,
      volume: null,
      signal: combined?.signal ?? null,
      score: combined?.score ?? null,
      sparkline: [...recentSparkline(prices), later.price].slice(-SPARKLINE_POINTS),
    };
  }
  const changePct = sessionChangePct(last, prev);
  const base = sessionPriorClose(last, prev);

  return {
    symbol: security.symbol,
    name: security.name,
    classification: security.classification,
    companyCode: security.companyCode,
    lastPrice: last?.close ?? null,
    lastDate: last?.date ?? null,
    changePct,
    change: changePct !== null && last && base !== null ? last.close - base : null,
    // A close taken from the page heading states no volume; zero would read
    // as a session nobody traded in. One from the live feed does state it.
    volume: last?.provisional ? last.volume || null : (last?.volume ?? null),
    signal: combined?.signal ?? null,
    score: combined?.score ?? null,
    sparkline: recentSparkline(prices),
  };
}

/**
 * Adds the running price to a company's series as today's point.
 *
 * Indicators computed from stored closes alone describe the market as it
 * stood at the last published session, so a stock that fell 15% this
 * morning still carried yesterday's АВАХ. The signal has to see the price
 * the screen is showing.
 */
function withLivePoint(
  prices: PricePoint[],
  live: LiveQuote | undefined,
  companyCode: number,
): PricePoint[] {
  const lastStored = prices.at(-1);
  const date = live?.at?.slice(0, 10);
  // What this point replaces, if it replaces one: the close before today.
  const priorClose =
    lastStored?.date === date ? prices.at(-2)?.close : lastStored?.close;

  // The bar itself comes from the shared builder, so the point appended here
  // and the candle the chart draws are the same bar. They were written twice
  // once, and the chart ended a session short of the price in the header.
  const bar = liveCandle(live, priorClose);
  if (!bar) return prices;

  const point: PricePoint = {
    ...bar,
    companyCode,
    vwap: bar.close,
    turnover: 0,
    trades: 0,
    previousClose: live!.previousClose ?? priorClose ?? 0,
  };

  if (lastStored?.date === bar.date) return [...prices.slice(0, -1), point];
  if (!lastStored || lastStored.date < bar.date) return [...prices, point];
  return prices;
}

async function computeDashboardRows(
  db: Db,
  options: { live?: Map<number, LiveQuote> } = {},
): Promise<DashboardRow[]> {
  // No financials read here any more. They were fetched to work out a market
  // median P/E for the rule engine that used to fill in a row's verdict, and
  // with that gone this is one fewer full-collection read on every rebuild.
  const [securities, pricesByCompany, combined, sheet] =
    await Promise.all([
      db
        .collection<Security>("securities")
        .find({ status: "active" })
        .sort({ symbol: 1 })
        .toArray(),
      getRecentPricesForAll(db),
      // The verdict every row carries, from the analysis a company's own page
      // shows. Never fatal: a failure here leaves the rows without a verdict
      // rather than serving no list at all — the prices, the changes and the
      // sparklines are still worth showing, and a second engine's answer in
      // that column is not.
      buildCombinedSignals(db, ulaanbaatarDay(new Date()), options.live).catch(
        (err) => {
          console.error("combined signals failed; rows will carry no verdict", err);
          return new Map<number, CombinedSignal>();
        },
      ),
      refreshCompanySheet(db),
    ]);

  const rows = securities.map((security) =>
    buildRow(
      security,
      withLivePoint(
        pricesByCompany.get(security.companyCode) ?? [],
        options.live?.get(security.companyCode),
        security.companyCode,
      ),
      combined.get(security.companyCode),
      sheet,
    ),
  );
  const undated = rows.filter((row) => row.undated).length;
  if (undated > 0) {
    console.log(`market list: ${undated} companies priced from the sheet, past their stored history`);
  }
  return rows;
}

const SNAPSHOT_KEY = "dashboardRows";
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
/**
 * Bump this whenever buildRow's logic changes in a way that should reach
 * users immediately rather than waiting out SNAPSHOT_TTL_MS or a background
 * sync — e.g. the sparkline calendar-window fallback below. A stored
 * snapshot from an older version is treated as stale regardless of age.
 */
const DASHBOARD_SCHEMA_VERSION = 6;

interface MarketSnapshot {
  key: string;
  rows: DashboardRow[];
  computedAt: Date;
  schemaVersion?: number;
  /**
   * When a rebuild started, so several readers arriving at once produce one
   * rather than one each. Cleared when it finishes; see the claim below.
   */
  rebuildStartedAt?: Date | null;
}

/**
 * Dashboard rows served from a stored snapshot. MSE publishes prices once a
 * day, so recomputing indicators for every listed company on each page view is
 * wasted work; the snapshot turns it into a single small read.
 */
export interface DashboardSnapshot {
  rows: DashboardRow[];
  /**
   * True when these rows are past their TTL and worth rebuilding. The caller
   * decides when — a page schedules it for after the response, a cron job
   * does it inline.
   */
  stale: boolean;
}

/**
 * The market list, from the snapshot, without ever making a reader wait for
 * one to be built.
 *
 * Rebuilding this is not a cache miss costing a database round trip. It reads
 * every active security, twelve years of prices for each, and then runs the
 * full combined analysis over all four hundred of them — three timeframes of
 * indicators, the ratios, the sector medians. During trading hours the price
 * tick refreshes it every two minutes and nobody ever sees that. After the
 * close it goes stale thirty minutes later, and whoever opened the app next
 * used to pay for the whole rebuild before a single row appeared: at 19:55,
 * long after the market shut, that is every evening visitor in turn.
 *
 * So staleness is reported rather than acted on. Half-hour-old prices on a
 * market that closed six hours ago are the same prices; a page that paints is
 * worth more than one that is exactly current, and the rebuild still happens
 * — just behind the response instead of in front of it.
 */
export async function getDashboardRows(db: Db): Promise<DashboardSnapshot> {
  const snapshots = db.collection<MarketSnapshot>("marketSnapshots");
  const cached = await snapshots.findOne({ key: SNAPSHOT_KEY });

  // An older row shape is not servable: the components tolerate missing
  // fields, but a bumped version means the logic behind a column changed and
  // showing the old answer is showing a wrong one.
  if (cached && cached.schemaVersion === DASHBOARD_SCHEMA_VERSION) {
    return {
      rows: cached.rows,
      stale: Date.now() - cached.computedAt.getTime() >= SNAPSHOT_TTL_MS,
    };
  }

  try {
    return { rows: await refreshDashboardSnapshot(db, { returnRows: true }), stale: false };
  } catch (err) {
    // Nothing servable and the rebuild failed. A stale snapshot of the wrong
    // shape still beats an error page.
    if (cached) {
      console.error("dashboard recompute failed, serving stale snapshot", err);
      return { rows: cached.rows, stale: true };
    }
    throw err;
  }
}

/**
 * Overlays the running price on rows served from the snapshot.
 *
 * The snapshot is built from stored closes, so during a session every list
 * — the market list, gainers, losers — shows the previous day's figures
 * while the detail page shows the live one. Only the price, its change and
 * the last sparkline point move; the signal and score stay as computed, so
 * a intraday tick cannot flap a recommendation.
 *
 * Deliberately not folded into getDashboardRows: the sync job reads those
 * rows too, and has no business making a third-party call.
 */
export interface LiveRows {
  rows: DashboardRow[];
  /** The day the figures describe, as far as anything here can establish. */
  session: string | null;
  /** The feed's newest entry, e.g. 2026-12-30T10:38:52+08:00; null without one. */
  at: string | null;
}

export async function applyLiveQuotes(
  rows: DashboardRow[],
  options: { extraCaCerts?: string } = {},
): Promise<LiveRows> {
  const [quotes, headings] = await Promise.all([
    fetchLiveQuotes(options).catch(() => new Map<number, LiveQuote>()),
    // The funds are not in the feed above, so in every list they sat
    // at the trading table's close — up to a day behind their own pages.
    // There are four; their page headings are asked alongside.
    headingQuotesFor(
      rows
        .filter((row) => row.classification === "fund")
        .map((row) => ({
          symbol: row.symbol,
          companyCode: row.companyCode,
          newestStoredClose: row.lastPrice,
        })),
    ).catch(() => new Map<number, LiveQuote>()),
  ]);

  if (quotes.size === 0 && headings.size === 0) {
    return { rows, session: latestSessionDate(rows), at: null };
  }

  // What day these figures describe. The feed dates its quotes, so it answers
  // this outright; without it the figures are the stored session's.
  let at: string | null = null;
  for (const quote of quotes.values()) {
    if (quote.at && (!at || quote.at > at)) at = quote.at;
  }
  const session = at?.slice(0, 10) ?? latestSessionDate(rows);

  const updated = rows.map((row) => {
    const live = quotes.get(row.companyCode) ?? headings.get(row.companyCode);

    if (!live || live.price === null) return row;

    const liveDate = live.at?.slice(0, 10) ?? row.lastDate;

    // marketinfo does not always state a change. When it doesn't, and the
    // row it is overlaying is a session older, the row's own close is the
    // previous one — which is exactly what the change is measured from.
    // Without this those securities carry no change at all and drop out of
    // the movers, which is how a day with fifty trades showed four.
    const priorClose =
      row.lastDate && liveDate && row.lastDate < liveDate ? row.lastPrice : null;
    const changePct =
      live.changePct ??
      (priorClose && priorClose > 0
        ? ((live.price - priorClose) / priorClose) * 100
        : row.changePct);
    // From a close where one is stated — the quote's own, then the row's —
    // and from the percentage only where neither is.
    const from =
      live.previousClose != null && live.previousClose > 0
        ? live.previousClose
        : priorClose && priorClose > 0
          ? priorClose
          : null;
    const change =
      changePct === null
        ? null
        : from !== null
          ? live.price - from
          : amountFromPct(live.price, changePct);

    return {
      ...row,
      lastPrice: live.price,
      changePct,
      change,
      lastDate: liveDate,
      undated: false,
      volume: live.volume ?? row.volume,
      // Keep the line ending where the number says it does.
      sparkline:
        row.sparkline.length > 0
          ? [...row.sparkline.slice(0, -1), live.price]
          : row.sparkline,
    };
  });

  return { rows: updated, session, at };
}

/**
 * The most recent session any row carries — the market's "today".
 *
 * Rows are dated by when the security last traded, and on MSE that is a very
 * uneven thing: of 423 listings only about 50 change hands on a given day,
 * while some have not traded since 2006. The newest date across all rows is
 * therefore the last session the market held.
 */
function latestSessionDate(rows: DashboardRow[]): string | null {
  let latest: string | null = null;
  for (const row of rows) {
    if (row.lastDate && (!latest || row.lastDate > latest)) latest = row.lastDate;
  }
  return latest;
}

/**
 * The session the movers should describe, and the rows that traded in it.
 *
 * Not simply the newest date any row carries. A running quote arrives for
 * one company the moment it trades, and that alone would make its date "the
 * session" — leaving the lists with that single row while yesterday's fifty
 * are excluded for being a day old. So the newest date that carries a real
 * session's worth of trades wins, and only if no date does that at all is
 * the newest one used. Either way the section prints the date it is talking
 * about, so a reader is never told Tuesday is Wednesday.
 */
export function tradedSession(
  rows: DashboardRow[],
  minimum: number,
): { session: string | null; rows: DashboardRow[] } {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (!row.lastDate || row.changePct === null) continue;
    counts.set(row.lastDate, (counts.get(row.lastDate) ?? 0) + 1);
  }

  const dates = [...counts.keys()].sort().reverse();
  const session = dates.find((d) => counts.get(d)! >= minimum) ?? dates[0] ?? null;
  if (!session) return { session: null, rows: [] };

  return {
    session,
    rows: rows.filter((r) => r.lastDate === session && r.changePct !== null),
  };
}

/**
 * Rows whose last trade falls in the same calendar month as `session`.
 *
 * A ranking by score has to bound how stale its inputs may be: indicators
 * computed from a series that stops months ago describe a market that no
 * longer exists, and on this exchange plenty of listings go that long without
 * a trade while keeping a price and a score.
 *
 * The month is taken from the session rather than from the clock, and the
 * difference only ever shows in the first days of a month: on the 1st, before
 * anything has traded, the wall clock says a month in which no session exists
 * and the rule would empty the list outright. Reckoned from the session it
 * means "the current month of trading", which on every day the market has
 * opened is the same month the calendar is on.
 */
export function tradedThisMonth(
  rows: DashboardRow[],
  session: string | null,
): DashboardRow[] {
  if (!session) return [];
  // Both sides are `YYYY-MM-DD`, where a lexical comparison is a chronological
  // one — the fixed-width digits are what makes that true.
  const from = `${session.slice(0, 7)}-01`;
  return rows.filter((r) => r.lastDate !== null && r.lastDate >= from);
}

/** Rebuild the snapshot immediately (called after a sync ingests new prices). */
/**
 * How long one rebuild may hold the claim before another may start.
 *
 * Long enough that a burst of readers arriving the minute a snapshot goes
 * stale produces one rebuild rather than a dozen of the most expensive query
 * this app has, and short enough that a run killed mid-flight by a function
 * timeout is not left blocking the next one for long.
 */
const REBUILD_CLAIM_MS = 3 * 60 * 1000;

export async function refreshDashboardSnapshot(
  db: Db,
  options: { returnRows: true },
): Promise<DashboardRow[]>;
export async function refreshDashboardSnapshot(db: Db): Promise<number>;
export async function refreshDashboardSnapshot(
  db: Db,
  options: { returnRows?: boolean } = {},
): Promise<number | DashboardRow[]> {
  const live = await fetchLiveQuotes({ budgetMs: 9_000 }).catch(() => new Map());
  const rows = await computeDashboardRows(db, { live });
  await db.collection<MarketSnapshot>("marketSnapshots").updateOne(
    { key: SNAPSHOT_KEY },
    {
      $set: {
        key: SNAPSHOT_KEY,
        rows,
        computedAt: new Date(),
        schemaVersion: DASHBOARD_SCHEMA_VERSION,
        rebuildStartedAt: null,
      },
    },
    { upsert: true },
  );
  return options.returnRows ? rows : rows.length;
}

/**
 * Rebuilds the snapshot unless somebody else already is.
 *
 * For the page path, where several readers can arrive within the same second
 * of a snapshot going stale and each schedule a rebuild behind their own
 * response. The claim is taken with one conditional update, so exactly one of
 * them wins it and the rest do nothing.
 */
export async function refreshDashboardSnapshotIfIdle(db: Db): Promise<boolean> {
  const claimedBefore = new Date(Date.now() - REBUILD_CLAIM_MS);
  const claim = await db
    .collection<MarketSnapshot>("marketSnapshots")
    .updateOne(
      {
        key: SNAPSHOT_KEY,
        $or: [
          { rebuildStartedAt: null },
          { rebuildStartedAt: { $exists: false } },
          { rebuildStartedAt: { $lt: claimedBefore } },
        ],
      },
      { $set: { rebuildStartedAt: new Date() } },
    );

  if (claim.modifiedCount === 0) return false;

  try {
    await refreshDashboardSnapshot(db);
    return true;
  } catch (err) {
    // Release the claim rather than leaving the next reader locked out for
    // three minutes over a failure that may not repeat.
    console.error("background dashboard rebuild failed", err);
    await db
      .collection<MarketSnapshot>("marketSnapshots")
      .updateOne({ key: SNAPSHOT_KEY }, { $set: { rebuildStartedAt: null } });
    return false;
  }
}

export async function getStockDetail(
  db: Db,
  symbol: string,
  /** Quotes the caller already has, so one render asks the feed once. */
  liveQuotes?: Map<number, LiveQuote>,
): Promise<StockDetail | null> {
  const security = await db
    .collection<Security>("securities")
    .findOne({ symbol: symbol.toUpperCase() });
  if (!security) return null;

  const [prices, fullHistory, financialsByCompany] = await Promise.all([
    getRecentPrices(db, security.companyCode),
    getFullPriceSeries(db, security.companyCode),
    getLatestFinancialsByCompany(db),
  ]);

  const marketMedianPe = getMarketMedianPe(financialsByCompany);
  const financials = financialsByCompany.get(security.companyCode) ?? null;
  const live =
    liveQuotes ?? (await fetchLiveQuotes().catch(() => new Map<number, LiveQuote>()));
  const recommendation = computeRecommendation(
    withLivePoint(prices, live.get(security.companyCode), security.companyCode),
    financials,
    marketMedianPe,
  );

  return {
    security,
    financials,
    priceHistory: prices,
    fullHistory,
    recommendation,
    marketMedianPe,
  };
}

/**
 * Makes sure this company's stored prices cover today, fetching them from
 * the exchange if they do not.
 *
 * **This is the only definition of "up to date" in the app, and every path
 * that shows a price calls it.** That is the whole point of the function.
 * There used to be two: this one asked whether the stored prices covered
 * "the market session", where the session was the newest date across a
 * dashboard snapshot that is itself built from stored prices and cached for
 * half an hour — so on a day when the live feed was quiet it would conclude
 * that Wednesday's close was current on Friday and skip the fetch. The quote
 * endpoint the page's own header polls a moment later asked a different
 * question: is the newest stored close older than today's date? It got the
 * right answer, fetched, and returned the real price.
 *
 * The visible result was a page that painted Wednesday's price and silently
 * corrected itself a second later, which is exactly what a reader should
 * never see and what this had already been fixed for once. Two paths to one
 * number will always drift apart eventually, so there is now one.
 *
 * Anchored to the calendar rather than to anything derived from the data it
 * is checking: circularity is what made the old test unfalsifiable. If the
 * newest stored close is not today's, the exchange is asked. A company that
 * did not trade today will not gain a close from that, so an attempt is
 * stamped and it is left alone for a few minutes rather than re-fetched on
 * every render.
 *
 * It blocks the page, deliberately. The figure a company's page leads with
 * is its price; a page that prints a stale one and corrects itself is worse
 * than a page that takes a moment.
 */
export async function ensurePricesCurrent(
  db: Db,
  symbol: string,
): Promise<void> {
  const security = await db
    .collection<Security>("securities")
    .findOne({ symbol: symbol.toUpperCase() });
  if (!security) return;

  const today = ulaanbaatarDay(new Date());
  const newest = await db
    .collection<PricePoint>("prices")
    .find({ companyCode: security.companyCode }, { projection: { _id: 0, date: 1 } })
    .sort({ date: -1 })
    .limit(1)
    .next();

  const shouldRefresh = needsPriceRefresh({
    newestStored: newest?.date ?? null,
    today,
    lastAttemptAt: security.pricesSyncedAt,
    now: Date.now(),
  });
  if (!shouldRefresh) return;

  try {
    const written = await syncPricesForCompany(db, security.companyCode, { heading: true });
    if (written > 0) await refreshSnapshotRow(db, security);
  } catch (err) {
    console.error(`price refresh failed for ${symbol}`, err);
  }

  // Stamped even when the fetch failed, so a source that is down is not
  // retried on every render of the page.
  await db
    .collection<Security>("securities")
    .updateOne(
      { companyCode: security.companyCode },
      { $set: { pricesSyncedAt: new Date(), pricesSyncedSession: today } },
    );
}

/**
 * Brings one company's row in the stored market list up to its stored prices.
 *
 * A company's page refreshes its own prices before it renders, and the list
 * is a snapshot rebuilt on a schedule — so a reader who opened a company and
 * went back saw the new close on one screen and the old one on the other.
 * Rebuilding the whole snapshot for one company's price is the full analysis
 * across every listing; this rewrites the one row's price, change, date,
 * volume and line, and leaves its verdict to the next rebuild as before.
 */
async function refreshSnapshotRow(db: Db, security: Security): Promise<void> {
  const row = buildRow(
    security,
    await getRecentPrices(db, security.companyCode),
    undefined,
    await getCompanySheet(db),
  );
  await db.collection<MarketSnapshot>("marketSnapshots").updateOne(
    { key: SNAPSHOT_KEY, "rows.companyCode": security.companyCode },
    {
      $set: {
        "rows.$.lastPrice": row.lastPrice,
        "rows.$.lastDate": row.lastDate,
        "rows.$.undated": row.undated ?? false,
        "rows.$.changePct": row.changePct,
        "rows.$.change": row.change,
        "rows.$.volume": row.volume,
        "rows.$.sparkline": row.sparkline,
      },
    },
  );
}

/**
 * getStockDetail with its prices brought up to the current session first.
 */
export async function getStockDetailFresh(
  db: Db,
  symbol: string,
): Promise<StockDetail | null> {
  const live = await fetchLiveQuotes().catch(() => new Map<number, LiveQuote>());
  await ensurePricesCurrent(db, symbol);
  return getStockDetail(db, symbol, live);
}

export const __testing = { buildRow, DASHBOARD_SCHEMA_VERSION };

/**
 * A row's move in tögrög: the one it carries, or — on a snapshot stored
 * before rows carried one — the price taken back out of the percentage.
 */
export function rowChange(row: Pick<DashboardRow, "change" | "changePct" | "lastPrice">): number | null {
  if (row.change !== undefined) return row.change;
  return amountFromPct(row.lastPrice, row.changePct);
}
