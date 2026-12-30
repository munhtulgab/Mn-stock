import type { Db } from "mongodb";
import {
  fetchListedHistory,
  historyUrl,
  type ListedHistory,
  type ListedSession,
} from "@/lib/bbe/history";
import { getCompanySheet } from "@/lib/companySheet";
import { SESSION_CLOSE, shiftDays, ulaanbaatarDay, ulaanbaatarTime } from "@/lib/day";
import { storeListedDividends } from "@/lib/dividends";
import type { PricePoint } from "@/lib/types";

/**
 * Fills the sessions the price history is missing, from stock.bbe.mn.
 *
 * The history stopped on 19 November 2026 and began again on 28 December,
 * when the live feed took over from the exchange's table: five weeks nobody
 * had a close for, and nothing at all for two of the funds, which no other
 * source this app reads will name.
 *
 * Every company is read once. After that a page is only asked for where it
 * has something to add: the funds, a company that has traded on a session the
 * store has no full row for, and each of the rest every few weeks for its
 * dividends.
 */

const STATE_KEY = "priceFill";
/** Raise to have every company read again. */
const VERSION = 1;
/** How far back a page is allowed to fill. Older than this was the exchange's own. */
const WINDOW_DAYS = 70;
/** How far back the two histories are compared before one is let into the other. */
const COMPARED_DAYS = 400;
const MIN_AGREEMENT = 0.8;
const CONCURRENCY = 3;
/** A run in progress is left alone for this long. */
const CLAIM_MS = 90_000;
/** How often a company nothing is missing from is read again, and how many a run. */
const REREAD_DAYS = 21;
const REREAD_AT_ONCE = 12;

interface FillState {
  key: string;
  version: number;
  /** The day each company was last read, by company code. */
  readOn: Record<string, string>;
  /**
   * The day each company's page last failed. The site answers 500 for a few
   * companies whenever it is asked, and asking every two minutes would not
   * change that: once a day is often enough.
   */
  failedOn?: Record<string, string>;
  claimedUntil: Date;
}

interface Listed {
  companyCode: number;
  symbol: string;
  classification?: string;
}

type Held = Pick<PricePoint, "date" | "close"> & { volume?: number; provisional?: boolean };

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.011, Math.max(a, b) * 0.001);
}

/**
 * Whether the page tells the same story as the store, where both tell one.
 *
 * With no session in common, the page's first new session has to follow from
 * the last close held. A company with nothing held has nothing to contradict.
 */
export function agrees(held: Held[], sessions: ListedSession[]): boolean {
  if (held.length === 0) return true;
  const closes = new Map(held.map((row) => [row.date, row.close]));
  const shared = sessions.filter((session) => closes.has(session.date));
  if (shared.length > 0) {
    const same = shared.filter((session) => near(session.close, closes.get(session.date)!));
    return same.length / shared.length >= MIN_AGREEMENT;
  }
  const last = held.reduce((a, b) => (b.date > a.date ? b : a));
  const next = sessions.find((session) => session.date > last.date);
  return next !== undefined && near(next.previousClose, last.close);
}

/**
 * The page's sessions the store has no full row for.
 *
 * A row with a volume stands, whoever it is from: the live feed's has the
 * number of trades besides. One without is a bare close, and the page has the
 * rest of that day.
 */
export function missingSessions(
  companyCode: number,
  held: Held[],
  sessions: ListedSession[],
  from: string,
  until: string,
): PricePoint[] {
  const rows = new Map(held.map((row) => [row.date, row]));
  return sessions.flatMap((session) => {
    if (session.date < from || session.date > until) return [];
    const row = rows.get(session.date);
    if (row && (!row.provisional || row.volume)) return [];
    return [
      {
        companyCode,
        ...session,
        vwap: session.turnover > 0 ? session.turnover / session.volume : session.close,
        trades: 0,
        // The exchange's own row still replaces it, should one ever be read.
        provisional: true,
      },
    ];
  });
}

/** Companies never read, less any whose page has already failed today. */
export function unreadOf<T extends { companyCode: number }>(
  active: T[],
  state: Partial<Pick<FillState, "readOn" | "failedOn">>,
  today: string,
): T[] {
  return active.filter(
    ({ companyCode }) =>
      state.readOn?.[companyCode] === undefined && state.failedOn?.[companyCode] !== today,
  );
}

/** Whose page has something to add, most wanted first. */
export function dueNow(
  active: Listed[],
  readOn: Record<string, string>,
  latest: Map<number, Held>,
  /** The last session each company is known to have traded, by ticker. */
  tradedOn: Map<string, string | null>,
  today: string,
): Listed[] {
  const lacking = active.filter((company) => {
    const last = latest.get(company.companyCode);
    if (company.classification === "fund") return true;
    const traded = tradedOn.get(company.symbol);
    if (traded && traded < today && (!last || last.date < traded)) return true;
    return last?.provisional === true && !last.volume;
  });
  const old = active
    .filter((company) => {
      const read = readOn[company.companyCode];
      return read !== undefined && read < shiftDays(today, -REREAD_DAYS);
    })
    .sort((a, b) => readOn[a.companyCode].localeCompare(readOn[b.companyCode]))
    .slice(0, REREAD_AT_ONCE);
  return [...new Set([...lacking, ...old])];
}

async function claim(db: Db): Promise<FillState | null> {
  const states = db.collection<FillState>("marketSnapshots");
  await states
    .updateOne(
      { key: STATE_KEY },
      { $setOnInsert: { key: STATE_KEY, version: VERSION, readOn: {}, claimedUntil: new Date(0) } },
      { upsert: true },
    )
    .catch(() => null);
  const claimed = await states.findOneAndUpdate(
    { key: STATE_KEY, claimedUntil: { $lt: new Date() } },
    { $set: { claimedUntil: new Date(Date.now() + CLAIM_MS) } },
  );
  if (!claimed) return null;
  return claimed.version === VERSION ? claimed : { ...claimed, readOn: {} };
}

async function latestHeld(db: Db): Promise<Map<number, Held>> {
  const rows = await db
    .collection<PricePoint>("prices")
    .aggregate<{ _id: number; row: Held }>([
      { $sort: { companyCode: 1, date: -1 } },
      {
        $group: {
          _id: "$companyCode",
          row: {
            $first: { date: "$date", close: "$close", volume: "$volume", provisional: "$provisional" },
          },
        },
      },
    ])
    .toArray();
  return new Map(rows.map(({ _id, row }) => [_id, row]));
}

async function store(
  db: Db,
  company: Listed,
  history: ListedHistory,
  now: Date,
): Promise<number> {
  const { companyCode, symbol } = company;
  await storeListedDividends(db, companyCode, history.dividends, historyUrl(symbol));

  const today = ulaanbaatarDay(now);
  const prices = db.collection<PricePoint>("prices");
  const projection = { _id: 0, date: 1, close: 1, volume: 1, provisional: 1 } as const;
  let held: Held[] = await prices
    .find({ companyCode, date: { $gte: shiftDays(today, -COMPARED_DAYS) } }, { projection })
    .toArray();
  if (held.length === 0) {
    held = await prices.find({ companyCode }, { projection }).sort({ date: -1 }).limit(1).toArray();
  }

  const until = ulaanbaatarTime(now) >= SESSION_CLOSE ? today : shiftDays(today, -1);
  const points = missingSessions(
    companyCode,
    held,
    history.sessions,
    shiftDays(today, -WINDOW_DAYS),
    until,
  );
  if (points.length === 0) return 0;
  if (!agrees(held, history.sessions)) {
    console.warn(`price fill: ${symbol} left alone, its page does not agree with the closes held`);
    return 0;
  }

  try {
    await prices.bulkWrite(
      points.map((point) => ({
        updateOne: {
          // Only ever a bare close or nothing. Where a full row got there in
          // the meantime the insert meets the unique index and stops.
          filter: { companyCode, date: point.date, provisional: true, volume: 0 },
          update: { $set: point },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
  return points.length;
}

export interface FillResult {
  /** Pages read. */
  read: number;
  /** Sessions written. */
  written: number;
  /** Companies whose first reading put weeks of sessions in at once. */
  caughtUp: number[];
  /** Companies not read even once yet. */
  remaining: number;
}

/**
 * Reads as many pages as the time allows.
 *
 * `firstOnly` is for the callers that run every couple of minutes: they work
 * through the companies never read, and once there are none cost one read of
 * the database.
 */
export async function fillPriceHistory(
  db: Db,
  { budgetMs, firstOnly = false }: { budgetMs: number; firstOnly?: boolean },
): Promise<FillResult> {
  const none: FillResult = { read: 0, written: 0, caughtUp: [], remaining: 0 };
  const now = new Date();
  const deadline = now.getTime() + budgetMs;
  const today = ulaanbaatarDay(now);

  const active = await db
    .collection("securities")
    .find({ status: "active" })
    .project<Listed>({ _id: 0, companyCode: 1, symbol: 1, classification: 1 })
    .toArray();
  if (firstOnly) {
    const state = await db.collection<FillState>("marketSnapshots").findOne({ key: STATE_KEY });
    if (state?.version === VERSION && unreadOf(active, state, today).length === 0) return none;
  }

  const state = await claim(db);
  if (!state) return none;
  const readOn = { ...state.readOn };
  const failedOn = { ...state.failedOn };
  const unread = unreadOf(active, state, today);
  let due: Listed[] = unread;
  if (!firstOnly) {
    const [sheet, latest] = await Promise.all([getCompanySheet(db), latestHeld(db)]);
    const tradedOn = new Map(
      [...(sheet?.rows.values() ?? [])].map((row) => [row.symbol, row.date ?? null]),
    );
    due = [...new Set([...dueNow(active, readOn, latest, tradedOn, today), ...unread])].filter(
      (company) => failedOn[company.companyCode] !== today,
    );
  }

  const first = new Set(unread.map((company) => company.companyCode));
  const result: FillResult = { ...none, caughtUp: [] };
  const queue = [...due];
  let failures = 0;
  try {
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        for (let company = queue.shift(); company; company = queue.shift()) {
          // Three refusals running is the site being down, or not wanting us.
          if (Date.now() >= deadline || failures >= 3) return;
          try {
            const history = await fetchListedHistory(company.symbol);
            const written = history ? await store(db, company, history, now) : 0;
            readOn[company.companyCode] = today;
            delete failedOn[company.companyCode];
            failures = 0;
            result.read++;
            result.written += written;
            if (written > 0 && first.has(company.companyCode)) {
              result.caughtUp.push(company.companyCode);
            }
          } catch (err) {
            failures++;
            failedOn[company.companyCode] = today;
            console.error(`price fill failed for ${company.symbol}`, err);
          }
        }
      }),
    );
  } finally {
    await db.collection<FillState>("marketSnapshots").updateOne(
      { key: STATE_KEY },
      { $set: { version: VERSION, readOn, failedOn, claimedUntil: new Date(0) } },
    );
  }

  result.remaining = unreadOf(active, { readOn, failedOn }, today).length;
  if (result.written > 0) {
    // The reviews are kept for half an hour, and this is what they are made of.
    await db
      .collection<{ key: string; computedAt: Date }>("marketSnapshots")
      .updateOne({ key: "marketReviews" }, { $set: { computedAt: new Date(0) } });
  }
  console.log(
    `price fill: ${result.read} pages read, ${result.written} sessions written, ` +
      `${result.remaining} companies still to read`,
  );
  return result;
}
