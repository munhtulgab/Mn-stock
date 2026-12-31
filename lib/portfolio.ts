import type { Db } from "mongodb";
import type {
  Holding,
  OrderSide,
  Portfolio,
  Security,
  PricePoint,
  Transaction,
  WatchlistItem,
} from "@/lib/types";
import { STARTING_CASH_BALANCE } from "@/lib/types";
import { fetchLiveQuotes, type LiveQuote } from "@/lib/marketinfo/quotes";
import { headingQuotesFor } from "@/lib/mse/quote";
import { getCompanySheet, laterClose } from "@/lib/companySheet";
import { priorClose } from "@/lib/priceChange";
export * from "@/lib/holdings";
import type { HoldingView } from "@/lib/holdings";

export class PortfolioError extends Error {}

export interface PortfolioSummary {
  cashBalance: number;
  holdings: HoldingView[];
  holdingsValue: number;
  totalValue: number;
  totalCostBasis: number;
  totalGainLoss: number;
  totalGainLossPct: number | null;
  todayGain: number;
  todayGainPct: number | null;
  /** The two sides of `todayGain`, both positive: what rose, and what fell. */
  todayUp: number;
  todayDown: number;
}

/**
 * The user's portfolio, opened with its starting balance the first time.
 * Done as one upsert rather than a read followed by an insert: two requests
 * arriving together would both find nothing, and the unique index on userId
 * would then fail the second one outright.
 */
async function getOrCreatePortfolio(db: Db, userId: string): Promise<Portfolio> {
  const portfolio = await db
    .collection<Portfolio>("portfolios")
    .findOneAndUpdate(
      { userId },
      {
        $setOnInsert: {
          userId,
          cashBalance: STARTING_CASH_BALANCE,
          updatedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: "after" },
    );
  return portfolio as Portfolio;
}

async function getLatestTwoPrices(
  db: Db,
  companyCode: number,
): Promise<{ last: PricePoint | null; prev: PricePoint | null }> {
  const rows = await db
    .collection<PricePoint>("prices")
    .find({ companyCode })
    .sort({ date: -1 })
    .limit(2)
    .toArray();
  return { last: rows[0] ?? null, prev: rows[1] ?? null };
}

/**
 * Latest two closes for many companies in one round trip. Holdings and
 * watchlists both need this, and querying per row turned a portfolio of N
 * positions into N sequential Atlas queries.
 */
async function getLatestTwoPricesForMany(
  db: Db,
  companyCodes: number[],
): Promise<Map<number, { last: PricePoint | null; prev: PricePoint | null }>> {
  const result = new Map<
    number,
    { last: PricePoint | null; prev: PricePoint | null }
  >();
  if (companyCodes.length === 0) return result;

  const groups = await db
    .collection<PricePoint>("prices")
    .aggregate<{ _id: number; prices: PricePoint[] }>([
      { $match: { companyCode: { $in: companyCodes } } },
      {
        $group: {
          _id: "$companyCode",
          prices: {
            $topN: {
              n: 2,
              sortBy: { date: -1 },
              output: {
                companyCode: "$companyCode",
                date: "$date",
                close: "$close",
                volume: "$volume",
                previousClose: "$previousClose",
              },
            },
          },
        },
      },
    ])
    .toArray();

  for (const g of groups) {
    result.set(g._id, { last: g.prices[0] ?? null, prev: g.prices[1] ?? null });
  }
  for (const code of companyCodes) {
    if (!result.has(code)) result.set(code, { last: null, prev: null });
  }
  return result;
}

/**
 * A running price, and what it moved from.
 *
 * The previous close travels with the price because the stored history
 * cannot be trusted to supply it. Once a session's close has been stored —
 * after the trading table is published, or a heading close is recorded — the
 * newest stored close *is* the running price, and measuring one against the
 * other put +0.00% under every company on the watchlist all evening.
 */
interface RunningPrice {
  price: number;
  /** The close the session opened from, where the source states it. */
  previousClose: number | null;
  /** `YYYY-MM-DD` of the session the price belongs to, where known. */
  date: string | null;
}

function runningFrom(quote: LiveQuote | undefined): RunningPrice | null {
  if (quote?.price == null) return null;
  return {
    price: quote.price,
    previousClose: quote.previousClose != null && quote.previousClose > 0 ? quote.previousClose : null,
    date: quote.at?.slice(0, 10) ?? null,
  };
}

/**
 * What today's move is measured from: the running price's own previous
 * close where it has one, and otherwise the stored close before the running
 * session — never a stored close of that same session.
 */
function sessionBase(
  running: RunningPrice | undefined,
  last: PricePoint | null,
  prev: PricePoint | null,
): number | null {
  if (!running) return priorClose(last, prev);
  if (running.previousClose !== null) return running.previousClose;
  if (last && running.date && last.date >= running.date) return priorClose(last, prev);
  return last?.close ?? null;
}

/**
 * Running prices for the securities held, keyed by company code.
 *
 * Valuing a portfolio at yesterday's close while every list on screen shows
 * the running price would have the same holding worth two different amounts
 * depending on which page you were looking at.
 */
async function livePricesFor(
  companyCodes: number[],
  waitMs?: number,
): Promise<Map<number, RunningPrice>> {
  if (companyCodes.length === 0) return new Map();
  // Kept in one variable so the request survives a caller that gives up on
  // it: `fetchLiveQuotes` holds the attempt in a module-level cache, so a
  // page that stops waiting still leaves a warm answer for the next one.
  const asked = fetchLiveQuotes().catch(() => new Map<number, LiveQuote>());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const quotes =
      waitMs === undefined
        ? await asked
        : await Promise.race([
            asked,
            new Promise<Map<number, LiveQuote>>((resolve) => {
              timer = setTimeout(() => resolve(new Map()), waitMs);
            }),
          ]);
    const prices = new Map<number, RunningPrice>();
    for (const code of companyCodes) {
      const running = runningFrom(quotes.get(code));
      if (running) prices.set(code, running);
    }
    return prices;
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The running prices, with the exchange's page heading filling in for
 * whatever the live feed does not carry — the funds, which it has none of.
 * Without this a fund was valued at the trading table's close, which runs up
 * to a day behind the price the fund's own page shows.
 */
async function currentPricesFor(
  items: { companyCode: number; symbol: string }[],
  latest: Map<number, { last: PricePoint | null }>,
  live: Map<number, RunningPrice>,
  waitMs?: number,
): Promise<Map<number, RunningPrice>> {
  const missing = items
    .filter((item) => !live.has(item.companyCode))
    .map((item) => ({
      symbol: item.symbol,
      companyCode: item.companyCode,
      newestStoredClose: latest.get(item.companyCode)?.last?.close ?? null,
    }))
    .filter((item) => item.newestStoredClose !== null);
  if (missing.length === 0) return live;

  const headings = await headingQuotesFor(missing, waitMs);
  const prices = new Map(live);
  for (const [code, quote] of headings) {
    const running = runningFrom(quote);
    if (running) prices.set(code, running);
  }
  return prices;
}

/**
 * The last of the three: a company that has traded since the stored history
 * ends. It is worth the new price, and has gained today only where the sheet
 * puts that price to its own day.
 */
async function withLaterCloses(
  db: Db,
  items: { companyCode: number; symbol: string }[],
  latest: Map<number, { last: PricePoint | null }>,
  live: Map<number, RunningPrice>,
): Promise<Map<number, RunningPrice>> {
  const missing = items.filter((item) => !live.has(item.companyCode));
  if (missing.length === 0) return live;

  const sheet = await getCompanySheet(db);
  const prices = new Map(live);
  for (const { companyCode, symbol } of missing) {
    const later = laterClose(sheet, symbol, latest.get(companyCode)?.last ?? null);
    if (!later) continue;
    prices.set(companyCode, {
      price: later.price,
      previousClose: later.date === sheet?.day ? later.previousClose : later.price,
      date: later.date,
    });
  }
  return prices;
}

export async function getPortfolioSummary(
  db: Db,
  userId: string,
): Promise<PortfolioSummary> {
  const [portfolio, holdingDocs] = await Promise.all([
    getOrCreatePortfolio(db, userId),
    db
      .collection<Holding>("holdings")
      .find({ userId, quantity: { $gt: 0 } })
      .toArray(),
  ]);
  return valuePortfolio(db, holdingDocs, portfolio.cashBalance);
}

/**
 * The same figures, for positions and a balance already in hand.
 *
 * Split out of `getPortfolioSummary` because that function opens a portfolio
 * that does not exist yet, and the admin area reads accounts it must not
 * write to: looking at somebody's page should not be what gives them a
 * starting balance. Everything below the balance is identical, so an
 * administrator and the account holder see the same valuation rather than
 * two figures that have to be reconciled.
 */
export async function valuePortfolio(
  db: Db,
  holdingDocs: Holding[],
  cashBalance: number,
  options: {
    /**
     * Longest this valuation will wait on the live feed before pricing at
     * the last stored close instead. Left out, it waits as long as the feed
     * is given — which is right for a page whose subject is the running
     * price, and wrong for one that merely states what an account is worth.
     */
    quoteWaitMs?: number;
  } = {},
): Promise<PortfolioSummary> {
  const companyCodes = holdingDocs.map((h) => h.companyCode);
  // Asked first and awaited last: the feed is the slow part of this, and the
  // two reads beside it are the database's.
  const feed = livePricesFor(companyCodes, options.quoteWaitMs);
  const [securities, pricesByCode] = await Promise.all([
    db
      .collection<Security>("securities")
      .find({ companyCode: { $in: companyCodes } })
      .toArray(),
    getLatestTwoPricesForMany(db, companyCodes),
  ]);
  const securityByCode = new Map(securities.map((s) => [s.companyCode, s]));

  // A fund is never on the live feed — its price is only on its own page —
  // so that page is asked for now, beside the feed, rather than once the
  // feed has answered without it. One after the other, the two waits added
  // up: an account holding ALTT and FTI sat through the feed's allowance and
  // then the pages' on top of it, which on the administration page was four
  // seconds of skeleton for figures that need two.
  const isFund = (h: Holding) => securityByCode.get(h.companyCode)?.classification === "fund";
  const [feedPrices, fundPrices] = await Promise.all([
    feed,
    currentPricesFor(holdingDocs.filter(isFund), pricesByCode, new Map(), options.quoteWaitMs),
  ]);
  // The feed's own figure still wins, should it ever carry a fund: the
  // second map is every feed price plus the pages for whatever it lacked.
  const livePrices = await withLaterCloses(
    db,
    holdingDocs,
    pricesByCode,
    new Map([
      ...fundPrices,
      ...(await currentPricesFor(
        holdingDocs.filter((h) => !isFund(h)),
        pricesByCode,
        feedPrices,
        options.quoteWaitMs,
      )),
    ]),
  );

  let holdingsValue = 0;
  let totalCostBasis = 0;
  let todayUp = 0;
  let todayDown = 0;

  const holdings: HoldingView[] = holdingDocs.map((h) => {
    const { last, prev } = pricesByCode.get(h.companyCode) ?? {
      last: null,
      prev: null,
    };
    const running = livePrices.get(h.companyCode);
    const currentPrice = running?.price ?? last?.close ?? null;
    const marketValue = (currentPrice ?? h.avgCost) * h.quantity;
    const costBasis = h.avgCost * h.quantity;
    const gainLoss = marketValue - costBasis;
    holdingsValue += marketValue;
    totalCostBasis += costBasis;
    // Against the previous session's close, so "today" means today whether
    // the price is a running one or the last published close.
    const base = sessionBase(running, last, prev);
    if (currentPrice !== null && base !== null) {
      const moved = (currentPrice - base) * h.quantity;
      if (moved > 0) todayUp += moved;
      else todayDown -= moved;
    }
    return {
      companyCode: h.companyCode,
      symbol: h.symbol,
      name: securityByCode.get(h.companyCode)?.name ?? h.symbol,
      quantity: h.quantity,
      avgCost: h.avgCost,
      currentPrice,
      marketValue,
      costBasis,
      gainLoss,
      gainLossPct: costBasis > 0 ? (gainLoss / costBasis) * 100 : null,
    };
  });

  const totalValue = cashBalance + holdingsValue;
  const totalGainLoss = holdingsValue - totalCostBasis;
  const todayGain = todayUp - todayDown;

  return {
    cashBalance,
    holdings: holdings.sort((a, b) => b.marketValue - a.marketValue),
    holdingsValue,
    totalValue,
    totalCostBasis,
    totalGainLoss,
    totalGainLossPct: totalCostBasis > 0 ? (totalGainLoss / totalCostBasis) * 100 : null,
    todayGain,
    todayGainPct: totalValue > todayGain ? (todayGain / (totalValue - todayGain)) * 100 : null,
    todayUp,
    todayDown,
  };
}

async function resolveSecurity(db: Db, symbol: string): Promise<Security> {
  const security = await db
    .collection<Security>("securities")
    .findOne({ symbol: symbol.toUpperCase() });
  if (!security) throw new PortfolioError("Тухайн компани олдсонгүй");
  return security;
}

/**
 * The price an order fills at. Uses the running price when the exchange is
 * quoting one, so a trade executes at the figure the screen was showing.
 */
/**
 * What an order of this side would actually fill at.
 *
 * A market buy takes the lowest price anyone is offering to sell at, and a
 * market sell hits the highest price anyone is bidding — that is what the
 * order book is. Falling back to the last price treats both sides as if
 * they traded at the mid, which is not what the exchange would have done.
 */
async function getFillPrice(
  db: Db,
  { companyCode, symbol }: Pick<Security, "companyCode" | "symbol">,
  side: OrderSide,
): Promise<number> {
  try {
    const quote = (await fetchLiveQuotes()).get(companyCode);
    const book = side === "BUY" ? quote?.ask : quote?.bid;
    if (book != null && book > 0) return book;
    if (quote?.price != null && quote.price > 0) return quote.price;
  } catch {
    // The stored close stands in below.
  }
  const { last } = await getLatestTwoPrices(db, companyCode);
  const later = laterClose(await getCompanySheet(db), symbol, last);
  if (later) return later.price;
  if (!last) throw new PortfolioError("Ханшийн мэдээлэл олдсонгүй");
  return last.close;
}

export async function buyStock(
  db: Db,
  userId: string,
  symbol: string,
  quantity: number,
): Promise<PortfolioSummary> {
  // Whole shares only. The form's min={1} is advisory — a hand-rolled request
  // could otherwise buy 0.5 of a share and leave a fractional holding that no
  // amount of selling clears evenly.
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new PortfolioError("Тоо ширхэг бүхэл, эерэг тоо байх ёстой");
  }
  const security = await resolveSecurity(db, symbol);
  const price = await getFillPrice(db, security, "BUY");
  const total = price * quantity;

  await getOrCreatePortfolio(db, userId);

  // Checked and deducted in one step. Reading the balance, comparing it and
  // writing back the difference lets two orders that arrive together both
  // pass the check and the second overwrite the first — and a double-tap on
  // a phone sends exactly that. The balance condition is part of the update,
  // so the second order finds nothing to match and is refused.
  const paid = await db.collection<Portfolio>("portfolios").updateOne(
    { userId, cashBalance: { $gte: total } },
    { $inc: { cashBalance: -total }, $set: { updatedAt: new Date() } },
  );
  if (paid.matchedCount === 0) {
    throw new PortfolioError("Үлдэгдэл хүрэлцэхгүй байна");
  }

  const existing = await db
    .collection<Holding>("holdings")
    .findOne({ userId, companyCode: security.companyCode });

  const newQuantity = (existing?.quantity ?? 0) + quantity;
  const newAvgCost = existing
    ? (existing.avgCost * existing.quantity + total) / newQuantity
    : price;

  await db.collection<Holding>("holdings").updateOne(
    { userId, companyCode: security.companyCode },
    {
      $set: {
        userId,
        companyCode: security.companyCode,
        symbol: security.symbol,
        quantity: newQuantity,
        avgCost: newAvgCost,
        updatedAt: new Date(),
      },
    },
    { upsert: true },
  );

  const transaction: Transaction = {
    userId,
    companyCode: security.companyCode,
    symbol: security.symbol,
    side: "BUY",
    quantity,
    price,
    total,
    createdAt: new Date(),
  };
  await db.collection<Transaction>("transactions").insertOne(transaction as never);

  return getPortfolioSummary(db, userId);
}

export async function sellStock(
  db: Db,
  userId: string,
  symbol: string,
  quantity: number,
): Promise<PortfolioSummary> {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new PortfolioError("Тоо ширхэг бүхэл, эерэг тоо байх ёстой");
  }
  const security = await resolveSecurity(db, symbol);
  const price = await getFillPrice(db, security, "SELL");
  const total = price * quantity;

  // Same reasoning as the purchase: the holding is checked and reduced in one
  // step, so two sells arriving together cannot both pass on the same shares.
  const sold = await db.collection<Holding>("holdings").findOneAndUpdate(
    { userId, companyCode: security.companyCode, quantity: { $gte: quantity } },
    { $inc: { quantity: -quantity }, $set: { updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!sold) {
    throw new PortfolioError("Танд хангалттай хувьцаа алга");
  }
  if (sold.quantity === 0) {
    await db
      .collection<Holding>("holdings")
      .deleteOne({ userId, companyCode: security.companyCode, quantity: 0 });
  }

  await getOrCreatePortfolio(db, userId);
  await db
    .collection<Portfolio>("portfolios")
    .updateOne(
      { userId },
      { $inc: { cashBalance: total }, $set: { updatedAt: new Date() } },
    );

  const transaction: Transaction = {
    userId,
    companyCode: security.companyCode,
    symbol: security.symbol,
    side: "SELL",
    quantity,
    price,
    total,
    createdAt: new Date(),
  };
  await db.collection<Transaction>("transactions").insertOne(transaction as never);

  return getPortfolioSummary(db, userId);
}

export async function getTransactions(db: Db, userId: string): Promise<Transaction[]> {
  return db
    .collection<Transaction>("transactions")
    .find({ userId })
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();
}

export async function getWatchlist(
  db: Db,
  userId: string,
): Promise<
  (WatchlistItem & {
    name: string;
    currentPrice: number | null;
    /** Today's move in tögrög, against the same close as `changePct`. */
    change: number | null;
    changePct: number | null;
  })[]
> {
  const items = await db
    .collection<WatchlistItem>("watchlist")
    .find({ userId })
    .sort({ addedAt: -1 })
    .toArray();

  const companyCodes = items.map((i) => i.companyCode);
  const [securities, pricesByCode, feedPrices] = await Promise.all([
    db
      .collection<Security>("securities")
      .find({ companyCode: { $in: companyCodes } })
      .toArray(),
    getLatestTwoPricesForMany(db, companyCodes),
    livePricesFor(companyCodes),
  ]);
  const securityByCode = new Map(securities.map((s) => [s.companyCode, s]));
  const livePrices = await withLaterCloses(
    db,
    items,
    pricesByCode,
    await currentPricesFor(items, pricesByCode, feedPrices),
  );

  return items.map((item) => {
    const { last, prev } = pricesByCode.get(item.companyCode) ?? {
      last: null,
      prev: null,
    };
    const running = livePrices.get(item.companyCode);
    const currentPrice = running?.price ?? last?.close ?? null;
    const base = sessionBase(running, last, prev);
    const moved = currentPrice !== null && base !== null && base > 0;
    return {
      // Field by field rather than the whole document: its own id is an
      // ObjectId, and these rows go to a client component, which takes plain
      // values and nothing with a toJSON.
      userId: item.userId,
      companyCode: item.companyCode,
      symbol: item.symbol,
      addedAt: item.addedAt,
      name: securityByCode.get(item.companyCode)?.name ?? item.symbol,
      currentPrice,
      change: moved ? currentPrice - base : null,
      changePct: moved ? ((currentPrice - base) / base) * 100 : null,
    };
  });
}

export async function addToWatchlist(db: Db, userId: string, symbol: string): Promise<void> {
  const security = await resolveSecurity(db, symbol);
  const item: WatchlistItem = {
    userId,
    companyCode: security.companyCode,
    symbol: security.symbol,
    addedAt: new Date(),
  };
  await db.collection<WatchlistItem>("watchlist").updateOne(
    { userId, companyCode: security.companyCode },
    { $setOnInsert: item },
    { upsert: true },
  );
}

export async function removeFromWatchlist(
  db: Db,
  userId: string,
  symbol: string,
): Promise<void> {
  const security = await resolveSecurity(db, symbol);
  await db
    .collection<WatchlistItem>("watchlist")
    .deleteOne({ userId, companyCode: security.companyCode });
}

export const __testing = { sessionBase };
