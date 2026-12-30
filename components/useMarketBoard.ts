"use client";

import { useCallback, useRef, useSyncExternalStore } from "react";
import { settled, type MarketBoard } from "@/lib/marketBoardView";

/**
 * One poll for the whole board, however many sections draw from it.
 *
 * The index cards sit at the top of the page and the movers well below them;
 * both come out of one answer, so they are always of the same moment. Polling
 * stops when the last of them leaves and pauses while the tab is hidden.
 */

/** As long as the server holds a quote, so every ask can bring a new one. */
const LIVE_POLL_MS = 5_000;
const CLOSED_POLL_MS = 60_000;

let board: MarketBoard | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let cadence = 0;
const listeners = new Set<() => void>();

function schedule(): void {
  const wanted = board?.marketOpen === false ? CLOSED_POLL_MS : LIVE_POLL_MS;
  if (timer && cadence === wanted) return;
  if (timer) clearInterval(timer);
  cadence = wanted;
  timer = setInterval(refresh, wanted);
}

async function refresh(): Promise<void> {
  if (document.visibilityState !== "visible") return;
  try {
    const res = await fetch("/api/market/board", { cache: "no-store" });
    if (!res.ok) return;
    const next: MarketBoard = await res.json();
    // Everybody left while this was on its way.
    if (listeners.size === 0) return;
    board = board ? settled(board, next) : next;
    schedule();
    for (const listener of listeners) listener();
  } catch {
    // A missed poll leaves the last figures standing.
  }
}

export function useMarketBoard(initial: MarketBoard): MarketBoard {
  const seed = useRef(initial);

  const subscribe = useCallback((onChange: () => void) => {
    const first = listeners.size === 0;
    if (first) board = seed.current;
    listeners.add(onChange);
    if (first) {
      schedule();
      document.addEventListener("visibilitychange", refresh);
      // At once as well: a page brought back from the router's cache is as
      // old as the last time it was looked at.
      refresh();
    }
    return () => {
      listeners.delete(onChange);
      if (listeners.size > 0) return;
      if (timer) clearInterval(timer);
      timer = null;
      board = null;
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  const snapshot = useCallback(() => board ?? seed.current, []);
  return useSyncExternalStore(subscribe, snapshot, () => seed.current);
}
