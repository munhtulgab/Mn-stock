import type { Db } from "mongodb";
import { fetchWithExtraCa } from "@/lib/tls/extraCa";

/**
 * Every listed company's last price and capitalisation, from two of
 * marketinfo's own public lists: the sheet behind its heat map
 * (trade.marketinfo.mn) and its company list (service.marketinfo.mn).
 *
 * The live feed names only what has traded today, about fifty companies, and
 * the exchange's own tables — where the rest of the market's closes came
 * from — have refused this app since December 2026. So a company that traded
 * in the weeks the store missed, and not since, kept the price it had in
 * November. The sheet carries all hundred and sixty-nine, traded or not.
 *
 * What the sheet does not carry is when an untraded company last changed
 * hands. The company list does, for the same prices and for two of the funds
 * besides, but it is a day behind: on the 30th it ends with the 28th. So the
 * price is the sheet's and the day is the list's, wherever the two agree on
 * what that price is. Where they do not, the day stays unknown.
 */

const SHEET_URL = "https://trade.marketinfo.mn/Home/HeatMapData";
const LIST_URL = "https://service.marketinfo.mn/data/company";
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
  /** The session `close` is from, `YYYY-MM-DD`; null where it is not stated. */
  date: string | null;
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
      date: item.traded === true ? day : null,
    });
  }
  return rows.size >= MIN_ROWS ? { day, rows } : null;
}

/** The company list, dated by the newest session in it. */
export function parseList(payload: unknown): CompanySheet | null {
  if (!Array.isArray(payload)) return null;
  const rows = new Map<string, SheetRow>();
  let day = "";
  for (const item of payload as Record<string, unknown>[]) {
    const symbol = typeof item?.symbol === "string" ? item.symbol.trim().toUpperCase() : "";
    const close = positive(item?.closePrice);
    const date = typeof item?.closeDate === "string" ? item.closeDate.slice(0, 10) : "";
    if (!symbol || close === null || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (date > day) day = date;
    rows.set(symbol, {
      symbol,
      close,
      previousClose: positive(item.preClosePrice),
      marketCap: positive(item.marketCap),
      date,
    });
  }
  return rows.size >= MIN_ROWS ? { day, rows } : null;
}

/** The two together; either will do on its own where the other is out. */
export function combine(
  sheet: CompanySheet | null,
  list: CompanySheet | null,
): CompanySheet | null {
  if (!sheet || !list) return sheet ?? list;
  const rows = new Map(list.rows);
  for (const [symbol, row] of sheet.rows) {
    const listed = list.rows.get(symbol);
    const agrees = listed !== undefined && sameClose(row.close, listed.close);
    rows.set(symbol, {
      ...row,
      date: row.date ?? (agrees ? listed.date : null),
      marketCap: row.marketCap ?? (agrees ? listed.marketCap : null),
    });
  }
  return { day: sheet.day > list.day ? sheet.day : list.day, rows };
}

async function readJson(url: string): Promise<unknown> {
  let body: string;
  try {
    const res = await fetch(url, {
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
    const res = await fetchWithExtraCa(url, {
      extraCerts: [],
      headers: HEADERS,
      timeoutMs: TIMEOUT_MS,
    });
    if (res.status !== 200) throw new Error(`company sheet answered ${res.status}`);
    body = res.body;
  }
  return JSON.parse(body);
}

async function fetchSheet(): Promise<CompanySheet | null> {
  const [sheet, list] = await Promise.all([
    readJson(SHEET_URL).then(parseSheet).catch((err) => {
      console.error("company sheet could not be read", err);
      return null;
    }),
    readJson(LIST_URL).then(parseList).catch((err) => {
      console.error("company list could not be read", err);
      return null;
    }),
  ]);
  return combine(sheet, list);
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
    if (!sheet) throw new Error("neither the sheet nor the list was recognised");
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
    console.error("company prices could not be refreshed", err);
    return getCompanySheet(db);
  }
}

export interface LaterClose {
  price: number;
  previousClose: number | null;
  /** Its last session's move, which is `date`'s and not today's. */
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
 * Null wherever the store is as good: a session as recent as the row's own or,
 * for a row that states none, the same price or one as recent as the sheet.
 */
export function laterClose(
  sheet: CompanySheet | null,
  symbol: string,
  stored: { date: string; close: number } | null,
): LaterClose | null {
  const row = sheet?.rows.get(symbol.toUpperCase());
  if (!sheet || !row) return null;
  // A copy stored before rows were dated has none; it is rebuilt with one the
  // next time the market list is.
  const date = row.date ?? null;
  if (stored) {
    if (stored.date >= (date ?? sheet.day)) return null;
    if (date === null && sameClose(row.close, stored.close)) return null;
  }
  return {
    price: row.close,
    previousClose: row.previousClose,
    changePct:
      row.previousClose !== null
        ? ((row.close - row.previousClose) / row.previousClose) * 100
        : null,
    date,
  };
}

/**
 * The closes of the newest finished session the sheet names, for the price
 * history.
 *
 * Only that one session. The rows before it are each company's last and
 * nobody else's: written into the history they would fill a missing week with
 * the few that did not trade after it, and the week's review would be of them.
 */
export function newestCloses(
  sheet: CompanySheet,
  /** The last day whose session is over. */
  until: string,
): { date: string; rows: SheetRow[] } | null {
  let date = "";
  for (const row of sheet.rows.values()) {
    if (row.date && row.date <= until && row.date > date) date = row.date;
  }
  if (!date) return null;
  return { date, rows: [...sheet.rows.values()].filter((row) => row.date === date) };
}
