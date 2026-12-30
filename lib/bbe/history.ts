import { fetchWithExtraCa } from "@/lib/tls/extraCa";

/**
 * A company's trading history and its dividends, from stock.bbe.mn.
 *
 * The exchange's own table is where this app's history came from, and the
 * exchange has refused automated readers since December 2026. This site keeps
 * the same table — five years of sessions a company, with the open, the range
 * and the volume — for everything listed, all four funds included, and beside
 * it every dividend with its decision date.
 *
 * One page a company, a megabyte of table each, and somebody's own site at
 * that: it is read once for the whole market and after that only for the few
 * companies something is missing from. See lib/priceFill.ts.
 */

const BASE = "https://stock.bbe.mn/Home/Stock";
const HEADERS = { Accept: "text/html", "User-Agent": "mn-stock.vercel.app" };
const TIMEOUT_MS = 12_000;

export interface ListedSession {
  date: string;
  open: number;
  high: number;
  low: number;
  previousClose: number;
  close: number;
  volume: number;
  turnover: number;
}

export interface ListedDividend {
  /** The day the payout was decided. */
  date: string;
  /** Tögrög a share. */
  amount: number;
}

export interface ListedHistory {
  /** Oldest first. */
  sessions: ListedSession[];
  dividends: ListedDividend[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function text(html: string): string {
  return html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
}

/** The body rows of the table with this id, as the text of their cells. */
function tableRows(html: string, id: string): string[][] {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return [];
  const end = html.indexOf("</table>", at);
  const table = html.slice(at, end < 0 ? undefined : end);
  return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => text(cell[1])),
  );
}

function amount(cell: string | undefined): number {
  const value = Number((cell ?? "").replace(/,/g, ""));
  return cell && Number.isFinite(value) ? value : 0;
}

/**
 * Null for a page about something else: a ticker the site does not know is
 * answered with its front page, and a 200.
 */
export function parseHistory(html: string, symbol: string): ListedHistory | null {
  const title = /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? "";
  if (!title.includes(`(${symbol})`)) return null;

  const sessions = new Map<string, ListedSession>();
  for (const cells of tableRows(html, "TradeHistroy")) {
    if (cells.length < 10 || !DAY.test(cells[0])) continue;
    const [open, high, low, previousClose, close] = cells.slice(1, 6).map(amount);
    const volume = amount(cells[8]);
    if (!(close > 0) || !(volume > 0)) continue;
    sessions.set(cells[0], {
      date: cells[0],
      open: open || close,
      high: Math.max(high, close),
      low: low > 0 ? Math.min(low, close) : close,
      previousClose,
      close,
      volume,
      turnover: amount(cells[9]),
    });
  }

  const dividends = new Map<string, ListedDividend>();
  for (const cells of tableRows(html, "DividendHistory")) {
    if (cells.length < 5 || !DAY.test(cells[1])) continue;
    const perShare = amount(cells[4]);
    // The same decision listed twice is one payout.
    if (perShare > 0) dividends.set(`${cells[1]}:${perShare}`, { date: cells[1], amount: perShare });
  }

  return {
    sessions: [...sessions.values()].sort((a, b) => a.date.localeCompare(b.date)),
    dividends: [...dividends.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export function historyUrl(symbol: string): string {
  return `${BASE}/${encodeURIComponent(symbol)}`;
}

export async function fetchListedHistory(symbol: string): Promise<ListedHistory | null> {
  const url = historyUrl(symbol);
  let html: string;
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`stock.bbe.mn answered ${res.status}`);
    html = await res.text();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("stock.bbe.mn")) throw err;
    const res = await fetchWithExtraCa(url, {
      extraCerts: [],
      headers: HEADERS,
      timeoutMs: TIMEOUT_MS,
    });
    if (res.status !== 200) throw new Error(`stock.bbe.mn answered ${res.status}`);
    html = res.body;
  }
  return parseHistory(html, symbol);
}
