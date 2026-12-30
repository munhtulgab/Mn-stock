import type { MarketIndexView } from "@/lib/indices";

/**
 * The home page's market board as it travels to the browser: the three
 * indices, the session's movers, and when the exchange last wrote an entry.
 *
 * Kept apart from what builds it, which reads the database and has no place
 * in a client bundle.
 */
export interface BoardMover {
  symbol: string;
  name: string;
  price: number | null;
  /** The move in tögrög. */
  change: number | null;
  changePct: number | null;
  sparkline: number[];
}

export interface MarketBoard {
  indices: MarketIndexView[];
  gainers: BoardMover[];
  losers: BoardMover[];
  /** The day the movers describe. */
  session: string | null;
  /** The newest entry behind them, "HH:MM", while they come from the feed. */
  at: string | null;
  /** Null when the exchange's status could not be read. */
  marketOpen: boolean | null;
}

/**
 * A new answer set against the one on screen.
 *
 * When the feed does not answer, the board falls back on stored closes, which
 * is right for a page being opened and wrong for one already showing the
 * running figures: a level would drop back to yesterday's for five seconds
 * and return. What is newer stays until something newer still replaces it.
 */
export function settled(shown: MarketBoard, next: MarketBoard): MarketBoard {
  const indices = next.indices.map((index) => {
    const before = shown.indices.find((i) => i.key === index.key);
    return before?.live && !index.live && before.date >= index.date ? before : index;
  });
  const older =
    shown.session !== null &&
    (next.session === null ||
      next.session < shown.session ||
      (next.session === shown.session && shown.at !== null && next.at === null));
  return {
    ...next,
    indices: indices.length > 0 ? indices : shown.indices,
    ...(older
      ? { gainers: shown.gainers, losers: shown.losers, session: shown.session, at: shown.at }
      : {}),
  };
}
