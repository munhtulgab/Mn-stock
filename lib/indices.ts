import type { Db } from "mongodb";
import { fillIndexHistory, getIndexSeries, recordIndexLevels } from "@/lib/indexHistory";
import { INDEX_KEYS, type IndexKey, type IndexPoint } from "@/lib/mse/indices";
import { fetchLiveIndices, type LiveIndex } from "@/lib/marketinfo/indices";
import { shiftDays } from "@/lib/day";

/** Trading days drawn in a card's mini trend line. */
const SPARKLINE_POINTS = 30;
const SNAPSHOT_KEY = "marketIndices";
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;

/** What a page waits for the running levels before showing the stored ones. */
const PAGE_BUDGET_MS = 3_500;

/**
 * How far apart two points of a trend line may be and still be neighbours.
 *
 * Past a long holiday, a line that stopped is not one to carry on from: the
 * next level would be drawn beside one from weeks before as though it were
 * the following day.
 */
const MAX_GAP_DAYS = 10;

export interface MarketIndexView {
  key: IndexKey;
  label: string;
  /** Latest index level, in index points. */
  value: number;
  date: string;
  change: number | null;
  changePct: number | null;
  sparkline: number[];
  /** True when the level is the running one rather than a stored close. */
  live?: boolean;
}

interface IndexSnapshot {
  key: string;
  indices: MarketIndexView[];
  computedAt: Date;
}

/**
 * One card, brought up to the level the feed states.
 *
 * The line is the app's own history where one was read and it is the longer.
 * Otherwise it carries on from the stored one, where that is recent, and
 * failing both starts from the previous close the feed states alongside the
 * level.
 */
function brought(
  label: string,
  stored: MarketIndexView | undefined,
  live: LiveIndex,
  history: IndexPoint[],
): MarketIndexView {
  const date = live.date ?? stored?.date ?? "";
  const recent = shiftDays(date, -MAX_GAP_DAYS);
  const held = history.filter((point) => point.date < date);
  const whole = (held.at(-1)?.date ?? "") >= recent && held.length >= (stored?.sparkline.length ?? 0);
  const joins = !whole && stored !== undefined && stored.date >= recent;

  let line: number[];
  if (joins) {
    line = date > stored.date ? [...stored.sparkline, live.value] : [...stored.sparkline.slice(0, -1), live.value];
  } else {
    const before = held.map((point) => point.value);
    if (before.length === 0 && live.previousClose !== null) before.push(live.previousClose);
    line = [...before, live.value];
  }

  return {
    key: live.key,
    label,
    value: live.value,
    date,
    change: live.change,
    changePct: live.changePct,
    sparkline: line.slice(-SPARKLINE_POINTS),
    live: true,
  };
}

function cardsFrom(
  stored: MarketIndexView[],
  live: Map<IndexKey, LiveIndex>,
  history: Partial<Record<IndexKey, IndexPoint[]>> = {},
): MarketIndexView[] {
  return INDEX_KEYS.flatMap(({ key, label }) => {
    const before = stored.find((index) => index.key === key);
    const level = live.get(key);
    if (level) return [brought(label, before, level, history[key] ?? [])];
    return before ? [before] : [];
  });
}

/**
 * The index cards: the stored trend lines, ending at the running levels.
 *
 * Served from the snapshot whatever its age, because the level comes from the
 * feed either way. {@link refreshMarketIndicesIfStale} keeps the snapshot
 * itself moving once a page has been sent.
 */
export async function getMarketIndices(db: Db): Promise<MarketIndexView[]> {
  const [cached, live] = await Promise.all([
    db.collection<IndexSnapshot>("marketSnapshots").findOne({ key: SNAPSHOT_KEY }),
    Promise.race([
      fetchLiveIndices(),
      new Promise<Map<IndexKey, LiveIndex>>((resolve) =>
        setTimeout(() => resolve(new Map()), PAGE_BUDGET_MS),
      ),
    ]).catch(() => new Map<IndexKey, LiveIndex>()),
  ]);
  return cardsFrom(cached?.indices ?? [], live);
}

/** Rebuilds the snapshot if it is due, for after a page has been sent. */
export async function refreshMarketIndicesIfStale(db: Db): Promise<void> {
  const cached = await db
    .collection<IndexSnapshot>("marketSnapshots")
    .findOne({ key: SNAPSHOT_KEY }, { projection: { computedAt: 1 } });
  if (cached && Date.now() - cached.computedAt.getTime() < SNAPSHOT_TTL_MS) return;
  try {
    await refreshMarketIndices(db);
  } catch (err) {
    console.error("index refresh failed", err);
  }
}

/**
 * Stores the session's levels and rebuilds the snapshot from them (called
 * after a price sync, and by the above).
 */
export async function refreshMarketIndices(db: Db): Promise<number> {
  const live = await fetchLiveIndices();
  // Nothing to say is not worth storing: it would only stamp an old snapshot
  // as a new one.
  if (live.size === 0) throw new Error("no index levels from the live feed");
  await recordIndexLevels(db, live);
  await fillIndexHistory(db).catch((err) => console.error("index history not filled", err));

  const snapshots = db.collection<IndexSnapshot>("marketSnapshots");
  const [cached, history] = await Promise.all([
    snapshots.findOne({ key: SNAPSHOT_KEY }),
    getIndexSeries(db),
  ]);
  const indices = cardsFrom(cached?.indices ?? [], live, history);
  await snapshots.updateOne(
    { key: SNAPSHOT_KEY },
    { $set: { key: SNAPSHOT_KEY, indices, computedAt: new Date() } },
    { upsert: true },
  );
  return indices.length;
}

export const __testing = { cardsFrom, SPARKLINE_POINTS };
