import type { IndexKey } from "@/lib/mse/indices";

/**
 * An index's daily closes from marketinfo.mn, as its home page charts them.
 *
 *     /data/index/top20/2015-12-01/2026-12-30
 *     [{ "ognoo": "2026-12-28T00:00:00", "value": 69420.03, "name": "TOP20" }, …]
 *
 * One level a session and no range. The rows come nearly in order, not in it.
 */

const BASE = "https://service.marketinfo.mn/data/index";
const TIMEOUT_MS = 10_000;

const PATHS: Record<IndexKey, string> = {
  top20: "top20",
  mseA: "index1cls",
  mseB: "index2cls",
};

/**
 * The most an index can really move in a session: no share on the exchange
 * may move further than fifteen percent in one.
 */
const MAX_MOVE = 0.15;

export interface IndexClose {
  date: string;
  value: number;
}

/** A level that neither of its neighbours is anywhere near is a misprint. */
function misprinted(before: IndexClose, point: IndexClose, after: IndexClose): boolean {
  const apart = (a: IndexClose, b: IndexClose) => Math.abs(a.value / b.value - 1) > MAX_MOVE;
  return apart(point, before) && apart(point, after) && !apart(before, after);
}

/** Oldest first, one a day. */
export function parseIndexCloses(payload: unknown): IndexClose[] {
  if (!Array.isArray(payload)) return [];
  const byDate = new Map<string, IndexClose>();
  for (const row of payload as { ognoo?: unknown; value?: unknown }[]) {
    const date = typeof row?.ognoo === "string" ? row.ognoo.slice(0, 10) : "";
    const value = row?.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    byDate.set(date, { date, value });
  }
  const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return points.filter(
    (point, i) =>
      i === 0 || i === points.length - 1 || !misprinted(points[i - 1], point, points[i + 1]),
  );
}

export async function fetchIndexCloses(
  key: IndexKey,
  from: string,
  to: string,
): Promise<IndexClose[]> {
  const res = await fetch(`${BASE}/${PATHS[key]}/${from}/${to}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`index history answered ${res.status} for ${key}`);
  return parseIndexCloses(await res.json());
}
