import { strict as assert } from "node:assert";
import { test } from "node:test";
import { __testing, MOVERS } from "./marketBoard";
import { settled, type MarketBoard } from "./marketBoardView";
import type { DashboardRow } from "./data";

const { moversOf } = __testing;

const TODAY = "2026-12-30";

function row(symbol: string, changePct: number | null, over: Partial<DashboardRow> = {}): DashboardRow {
  return {
    symbol,
    name: symbol,
    classification: "I",
    companyCode: 1,
    lastPrice: 100,
    lastDate: TODAY,
    changePct,
    change: changePct,
    volume: 1,
    signal: null,
    score: null,
    sparkline: [],
    ...over,
  };
}

const symbols = (movers: { symbol: string }[]) => movers.map((m) => m.symbol);

test("the ranking is the exchange's own for 30 December 2026, 10:40", () => {
  // Read off mse.mn's front page at that minute, funds and all; it lists MFG
  // under a tab of its own.
  const rows = [
    row("MCH", 0.37), row("MNDL", 0.39), row("GOV", 0.45), row("GAZR", 0.87),
    row("MFG", 2.31, { classification: "fund" }), row("TDB", 0.94), row("RMC", 1.3),
    row("SUN", 2.04), row("TTL", 2.4), row("TUM", 2.72), row("HRM", 6.1),
    row("MSE", 0.23), row("NEH", 0.2), row("APU", 0),
    row("HSR", -14.98), row("TNGR", -14.44), row("AIC", -10.29), row("MFC", -6.84),
    row("SBM", -6.21), row("GLMT", -4.33), row("AMT", -3.88), row("AARD", -3.46),
    row("MNP", -3.33), row("TGI", -2.03), row("ADB", -1.8),
  ];
  const board = moversOf(rows, TODAY);
  assert.deepEqual(symbols(board.gainers), [
    "HRM", "TUM", "TTL", "SUN", "RMC", "TDB", "GAZR", "GOV", "MNDL", "MCH",
  ]);
  assert.deepEqual(symbols(board.losers), [
    "HSR", "TNGR", "AIC", "MFC", "SBM", "GLMT", "AMT", "AARD", "MNP", "TGI",
  ]);
  assert.equal(board.gainers.length, MOVERS);
});

test("the first move of a morning is already today's board", () => {
  const yesterday = Array.from({ length: 30 }, (_, i) =>
    row(`Y${i}`, i - 15, { lastDate: "2026-12-28" }),
  );
  const board = moversOf([...yesterday, row("TDB", 1.2)], TODAY);
  assert.equal(board.session, TODAY);
  assert.deepEqual(symbols(board.gainers), ["TDB"]);
});

test("before anything has moved the last session stands", () => {
  const yesterday = Array.from({ length: 30 }, (_, i) =>
    row(`Y${i}`, i - 15, { lastDate: "2026-12-28" }),
  );
  const board = moversOf([...yesterday, row("TDB", 0)], TODAY);
  assert.equal(board.session, "2026-12-28");
  assert.equal(board.losers.length, MOVERS);
});

/* ---------------------------------------------------------------------- */

function board(over: Partial<MarketBoard> = {}): MarketBoard {
  const index = {
    key: "top20" as const, label: "TOP-20", value: 69_333.28, date: TODAY,
    change: -86.75, changePct: -0.12, sparkline: [], live: true,
  };
  return {
    indices: [index], gainers: [], losers: [], session: TODAY, at: "10:40",
    marketOpen: true, ...over,
  };
}

test("a feed that misses a turn does not put yesterday back on screen", () => {
  const shown = board();
  const stored = board({
    indices: [{ ...shown.indices[0], value: 69_420.03, date: "2026-12-28", live: undefined }],
    session: "2026-12-28",
    at: null,
  });
  const after = settled(shown, stored);
  assert.equal(after.indices[0].value, 69_333.28);
  assert.equal(after.session, TODAY);
  assert.equal(after.at, "10:40");
});

test("a newer answer replaces everything", () => {
  const next = board({
    indices: [{ ...board().indices[0], value: 69_279.98 }],
    at: "10:41",
  });
  const after = settled(board(), next);
  assert.equal(after.indices[0].value, 69_279.98);
  assert.equal(after.at, "10:41");
});
