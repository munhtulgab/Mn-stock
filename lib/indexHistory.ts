import type { Db } from "mongodb";
import { SESSION_CLOSE, ulaanbaatarDay, ulaanbaatarTime } from "@/lib/day";
import { INDEX_KEYS, type IndexKey, type IndexPoint } from "@/lib/mse/indices";
import type { LiveIndex } from "@/lib/marketinfo/indices";

/**
 * The app's own daily history of the exchange's indices.
 *
 * The exchange's old site served each index's whole history, and the app read
 * it from there whenever it needed one. The site it was replaced with in
 * autumn 2026 does not serve it anywhere an automated reader is welcome, so
 * the history is kept here instead: one point per index per session, from the
 * feed the running levels already come from. It begins when this did.
 */

const COLLECTION = "indexHistory";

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
