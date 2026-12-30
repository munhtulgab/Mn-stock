import type { Db } from "mongodb";
import { fetchWithExtraCa } from "@/lib/tls/extraCa";

/**
 * Every listed company's last price and capitalisation, from the sheet behind
 * marketinfo's heat map (trade.marketinfo.mn).
 *
 * The live feed names only what has traded today, about fifty companies, and
 * the exchange's own tables — where the rest of the market's closes came
 * from — have refused this app since December 2026. So a company that traded
 * in the weeks the store missed, and not since, kept the price it had in
 * November. This sheet carries all hundred and sixty-nine, traded or not.
 *
 * What it does not carry is when an untraded company last changed hands. A
 * price from it can therefore replace a stored one, but never be written into
 * the price history, which is a list of dated sessions.
 */

const ENDPOINT = "https://trade.marketinfo.mn/Home/HeatMapData";
const HEADERS = { Accept: "application/json" };
const TIMEOUT_MS = 8_000;
/** Fewer rows than this is a sheet that arrived broken, not a small market. */
const MIN_ROWS = 50;

const SNAPSHOT_KEY = "companySheet";
/** One render reads the sheet several times over. */
const CACHE_MS = 30_000;

export interface SheetRow {
  symbol: string;
  /** What it last traded at. */
  close: number;
  /** The close before that one. */
  previousClose: number | null;
  /** Tögrög. */
  marketCap: number | null;
  /** Whether `close` is from the sheet's own day. */
  traded: boolean;
}

export interface CompanySheet {
  /** The session the sheet describes, `YYYY-MM-DD`. */
  day: string;
  rows: Map<string, SheetRow>;
}

interface SheetSnapshot {
  key: string;
  day: string;
  rows: SheetRow[];
  computedAt: Date;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function parseSheet(payload: unknown): CompanySheet | null {
  const { items, reportDate } = (payload ?? {}) as {
    items?: unknown;
    reportDate?: unknown;
  };
  const day = typeof reportDate === "string" ? reportDate.replace(/\./g, "-") : "";
  if (!Array.isArray(items) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;

  const rows = new Map<string, SheetRow>();
  for (const item of items as Record<string, unknown>[]) {
    const symbol = typeof item?.symbol === "string" ? item.symbol.trim().toUpperCase() : "";
    const close = positive(item?.close);
    if (!symbol || close === null) continue;
    rows.set(symbol, {
      symbol,
      close,
      // The sheet's own percentage is not taken: it is capped at the daily
      // limit, so ХҮНС going from 10 to 20 is stated as +15%.
      previousClose: positive(item.prev),
      marketCap: positive(item.mcap),
      traded: item.traded === true,
    });
  }
  return rows.size >= MIN_ROWS ? { day, rows } : null;
}

async function fetchSheet(): Promise<CompanySheet | null> {
  let body: string;
  try {
    const res = await fetch(ENDPOINT, {
      headers: HEADERS,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`company sheet answered ${res.status}`);
    body = await res.text();
  } catch (err) {
    // An answer is final; anything else may be the certificate chain that
    // marketinfo's hosts leave incomplete.
    if (err instanceof Error && err.message.startsWith("company sheet")) throw err;
    const res = await fetchWithExtraCa(ENDPOINT, {
      extraCerts: [],
      headers: HEADERS,
      timeoutMs: TIMEOUT_MS,
    });
    if (res.status !== 200) throw new Error(`company sheet answered ${res.status}`);
    body = res.body;
  }
  return parseSheet(JSON.parse(body));
}

let cache: { at: number; sheet: CompanySheet | null } | null = null;

/** The sheet as last stored; null where none has been. */
export async function getCompanySheet(db: Db): Promise<CompanySheet | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.sheet;
  const stored = await db
    .collection<SheetSnapshot>("marketSnapshots")
    .findOne({ key: SNAPSHOT_KEY })
    .catch(() => null);
  const sheet = stored
    ? { day: stored.day, rows: new Map(stored.rows.map((row) => [row.symbol, row])) }
    : null;
  cache = { at: Date.now(), sheet };
  return sheet;
}

/** Reads the sheet afresh and stores it, falling back on the stored one. */
export async function refreshCompanySheet(db: Db): Promise<CompanySheet | null> {
  try {
    const sheet = await fetchSheet();
    if (!sheet) throw new Error("company sheet not recognised");
    await db.collection<SheetSnapshot>("marketSnapshots").updateOne(
      { key: SNAPSHOT_KEY },
      {
        $set: {
          key: SNAPSHOT_KEY,
          day: sheet.day,
          rows: [...sheet.rows.values()],
          computedAt: new Date(),
        },
      },
      { upsert: true },
    );
    cache = { at: Date.now(), sheet };
    return sheet;
  } catch (err) {
    console.error("company sheet could not be read", err);
    return getCompanySheet(db);
  }
}

export interface LaterClose {
  price: number;
  previousClose: number | null;
  /** Its last session's move, not today's unless `date` says so. */
  changePct: number | null;
  /** Null when all that is known is that it is after the stored close. */
  date: string | null;
}

/** Two sources' prices for one close, which differ at most by a rounding. */
function sameClose(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(0.01, a * 0.0001);
}

/**
 * The company's last price, where it is from after the newest close stored.
 *
 * Null wherever the store is as good: the same price, or a session as recent
 * as the sheet itself.
 */
export function laterClose(
  sheet: CompanySheet | null,
  symbol: string,
  stored: { date: string; close: number } | null,
): LaterClose | null {
  const row = sheet?.rows.get(symbol.toUpperCase());
  if (!sheet || !row) return null;
  if (stored && (stored.date >= sheet.day || sameClose(row.close, stored.close))) return null;
  return {
    price: row.close,
    previousClose: row.previousClose,
    changePct:
      row.previousClose !== null
        ? ((row.close - row.previousClose) / row.previousClose) * 100
        : null,
    date: row.traded ? sheet.day : null,
  };
}
