import type { Db } from "mongodb";
import { SESSION_CLOSE, shiftDays, ulaanbaatarDay, ulaanbaatarTime } from "@/lib/day";
import { fetchIndexCloses, type IndexClose } from "@/lib/marketinfo/indexHistory";
import { INDEX_KEYS, type IndexKey, type IndexPoint } from "@/lib/mse/indices";
import type { LiveIndex } from "@/lib/marketinfo/indices";

/**
 * The app's own daily history of the exchange's indices.
 *
 * The exchange's old site served each index's whole history, and the app read
 * it from there whenever it needed one. The site it was replaced with in
 * autumn 2026 does not serve it anywhere an automated reader is welcome, so
 * the history is kept here instead: one point per index per session, from the
 * feed the running levels already come from, and everything before that — and
 * any session missed since — from the closes marketinfo charts on its own
 * home page.
 */

const COLLECTION = "indexHistory";
const FILL_KEY = "indexHistoryFill";
/** Raise to have the whole history read again. */
const FILL_VERSION = 1;

/**
 * How far back each index is held. TOP-20 is what every beta is measured
 * against, gold's over the metal's whole series, so it is held as far as the
 * source's own chart goes. The others are only ever drawn for their last
 * weeks and compared across a month.
 */
const TOP20_FROM = "2015-12-01";
const OTHERS_DAYS = 400;
/** What a day's fill looks back over, once the history is there. */
const RECENT_DAYS = 45;

export type IndexSeries = Partial<Record<IndexKey, IndexPoint[]>>;

interface IndexHistoryDoc extends IndexPoint {
  key: IndexKey;
}

/** A session's levels, once it is over; a running level is not a close. */
export function closedLevels(
  live: Map<IndexKey, LiveIndex>,
  now: Date,
): IndexHistoryDoc[] {
  const today = ulaanbaatarDay(now);
  return [...live.values()].flatMap((index) => {
    const { key, date, value } = index;
    if (!date || date > today || !(value > 0)) return [];
    if (date === today && ulaanbaatarTime(now) < SESSION_CLOSE) return [];
    // An index standing exactly where it closed is a day nothing traded on,
    // whatever date the feed has put to it.
    if (value === index.previousClose) return [];
    return [{ key, date, value, high: index.high ?? value, low: index.low ?? value }];
  });
}

export async function recordIndexLevels(
  db: Db,
  live: Map<IndexKey, LiveIndex>,
  now = new Date(),
): Promise<number> {
  const points = closedLevels(live, now);
  if (points.length === 0) return 0;
  await db.collection<IndexHistoryDoc>(COLLECTION).bulkWrite(
    points.map((point) => ({
      updateOne: {
        filter: { key: point.key, date: point.date },
        update: { $set: point },
        upsert: true,
      },
    })),
    { ordered: false },
  );
  return points.length;
}

/** The closes no point is held for, among sessions that are over. */
export function missingCloses(
  key: IndexKey,
  closes: IndexClose[],
  held: Set<string>,
  now: Date,
): IndexHistoryDoc[] {
  const today = ulaanbaatarDay(now);
  return closes
    .filter(({ date }) => date < today && !held.has(date))
    .map(({ date, value }) => ({ key, date, value, high: value, low: value }));
}

/**
 * Fills the history from marketinfo's own, once a day.
 *
 * A point already held stands: it came from the live feed, which states the
 * session's range as well as its close.
 */
export async function fillIndexHistory(db: Db, now = new Date()): Promise<number> {
  const today = ulaanbaatarDay(now);
  const snapshots = db.collection<{ key: string; day: string; version: number }>("marketSnapshots");
  const last = await snapshots.findOne({ key: FILL_KEY });
  const whole = last?.version !== FILL_VERSION;
  if (!whole && last.day === today) return 0;

  const history = db.collection<IndexHistoryDoc>(COLLECTION);
  let added = 0;
  for (const { key } of INDEX_KEYS) {
    const from = !whole
      ? shiftDays(today, -RECENT_DAYS)
      : key === "top20"
        ? TOP20_FROM
        : shiftDays(today, -OTHERS_DAYS);
    const closes = await fetchIndexCloses(key, from, today);
    if (closes.length === 0) throw new Error(`no index history for ${key}`);
    const held = await history
      .find({ key, date: { $gte: from } }, { projection: { _id: 0, date: 1 } })
      .toArray();
    const points = missingCloses(key, closes, new Set(held.map((point) => point.date)), now);
    if (points.length === 0) continue;
    try {
      await history.insertMany(points, { ordered: false });
    } catch (err) {
      // Another render was filling it at the same moment. Its points are the
      // same ones, and the rest of this batch went in regardless.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
    added += points.length;
  }

  await snapshots.updateOne(
    { key: FILL_KEY },
    { $set: { key: FILL_KEY, day: today, version: FILL_VERSION } },
    { upsert: true },
  );
  if (added > 0) console.log(`index history: ${added} closes filled in from marketinfo`);
  return added;
}

/** Every session held, oldest first. */
export async function getIndexSeries(db: Db): Promise<IndexSeries> {
  const rows = await db
    .collection<IndexHistoryDoc>(COLLECTION)
    .find({}, { projection: { _id: 0 } })
    .sort({ date: 1 })
    .toArray();
  const series: IndexSeries = {};
  for (const { key } of INDEX_KEYS) {
    const points = rows
      .filter((row) => row.key === key)
      .map(({ date, value, high, low }) => ({ date, value, high, low }));
    if (points.length > 0) series[key] = points;
  }
  return series;
}
