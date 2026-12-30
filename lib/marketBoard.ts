import type { Db } from "mongodb";
import {
  applyLiveQuotes,
  getDashboardRows,
  rowChange,
  tradedSession,
  type DashboardRow,
  type LiveRows,
} from "@/lib/data";
import { getMarketIndices, type MarketIndexView } from "@/lib/indices";
import { fetchMarketOpen } from "@/lib/marketinfo/quotes";
import { getSettings } from "@/lib/settings";
import type { BoardMover, MarketBoard } from "@/lib/marketBoardView";

/** Gainers and losers shown, the same ten each as the exchange's front page. */
export const MOVERS = 10;

function toMover(row: DashboardRow): BoardMover {
  return {
    symbol: row.symbol,
    name: row.name,
    price: row.lastPrice,
    change: rowChange(row),
    changePct: row.changePct,
    sparkline: row.sparkline,
  };
}

/**
 * The session's furthest movers, chosen the way mse.mn chooses them.
 *
 * Shares only. The exchange lists its funds under a tab of their own, and
 * with them in the same ranking a fund up 2.31% took a place the exchange
 * gives to a share, so every row under it was one off from theirs.
 *
 * And the session that is on from its first move. This used to wait for a
 * dozen trades before leaving yesterday's board, which for the first minutes
 * of a morning was a different day from the one the exchange was showing.
 */
function moversOf(
  rows: DashboardRow[],
  current: string | null,
): Pick<MarketBoard, "gainers" | "losers" | "session"> {
  const shares = rows.filter((row) => row.classification !== "fund");
  const today = shares.filter((row) => row.lastDate === current && row.changePct !== null);
  const moved = today.some((row) => row.changePct !== 0)
    ? { session: current, rows: today }
    : tradedSession(shares, MOVERS * 2);

  // Ties go by ticker, so two equal moves do not trade places between polls.
  const ranked = [...moved.rows].sort(
    (a, b) => b.changePct! - a.changePct! || a.symbol.localeCompare(b.symbol),
  );
  return {
    session: moved.session,
    gainers: ranked.filter((row) => row.changePct! > 0).slice(0, MOVERS).map(toMover),
    losers: ranked
      .filter((row) => row.changePct! < 0)
      .sort((a, b) => a.changePct! - b.changePct! || a.symbol.localeCompare(b.symbol))
      .slice(0, MOVERS)
      .map(toMover),
  };
}

export function boardFrom(
  live: LiveRows,
  indices: MarketIndexView[],
  marketOpen: boolean | null,
): MarketBoard {
  const movers = moversOf(live.rows, live.session);
  return {
    ...movers,
    indices,
    at: movers.session !== null && live.at?.startsWith(movers.session) ? live.at.slice(11, 16) : null,
    marketOpen,
  };
}

/**
 * The rows the quotes are laid over, held for a minute.
 *
 * Names, classes and trend lines, none of which move during a session, and
 * the open page asks for the board every few seconds.
 */
const ROWS_CACHE_MS = 60_000;
let rowsCache: { at: number; rows: DashboardRow[] } | null = null;

async function baseRows(db: Db): Promise<DashboardRow[]> {
  if (rowsCache && Date.now() - rowsCache.at < ROWS_CACHE_MS) return rowsCache.rows;
  const { rows } = await getDashboardRows(db);
  rowsCache = { at: Date.now(), rows };
  return rows;
}

/** The board as it stands now, for a page that is already open. */
export async function getMarketBoard(db: Db): Promise<MarketBoard> {
  const [rows, settings] = await Promise.all([baseRows(db), getSettings(db)]);
  const [live, indices, marketOpen] = await Promise.all([
    applyLiveQuotes(rows, { extraCaCerts: settings.extraCaCerts }),
    getMarketIndices(db),
    fetchMarketOpen().catch(() => null),
  ]);
  return boardFrom(live, indices, marketOpen);
}

export const __testing = { moversOf };
