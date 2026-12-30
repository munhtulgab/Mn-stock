import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  combine,
  laterClose,
  newestCloses,
  parseList,
  parseSheet,
  type CompanySheet,
} from "./companySheet";
import { __testing } from "./data";
import type { PricePoint, Security } from "./types";

/** Rows as trade.marketinfo.mn served them on 30 December 2026. */
const ITEMS = [
  { symbol: "HSG", name: "Хөсөг Трейд ХК", prev: 48200, close: 41000, change: -14.94, mcap: 12127513000, traded: false },
  { symbol: "KHAN", name: "Хаан Банк ХК", prev: 2417, close: 2424, change: 0.29, mcap: 4640000000000, traded: true },
  { symbol: "HUN", name: "Увс Хүнс ХК", prev: 10, close: 20, change: 15, mcap: 2254320, traded: false },
  { symbol: "DSS", name: "Дархан сэлэнгийн цахилгаан", prev: 0, close: 53, change: 0, mcap: 550411148, traded: false },
];
const FILLER = Array.from({ length: 50 }, (_, i) => ({
  symbol: `X${i}`, prev: 100, close: 100, change: 0, mcap: 1, traded: false,
}));

function sheet(): CompanySheet {
  const parsed = parseSheet({ items: [...ITEMS, ...FILLER], reportDate: "2026.12.30" });
  assert.ok(parsed);
  return parsed;
}

test("the sheet is dated and keyed by ticker", () => {
  const parsed = sheet();
  assert.equal(parsed.day, "2026-12-30");
  assert.equal(parsed.rows.get("HSG")?.close, 41000);
  assert.equal(parsed.rows.get("KHAN")?.marketCap, 4640000000000);
  // No close before this one is an absence, not a price of nothing.
  assert.equal(parsed.rows.get("DSS")?.previousClose, null);
});

test("a sheet that arrived broken is no sheet", () => {
  assert.equal(parseSheet({ items: ITEMS, reportDate: "2026.12.30" }), null);
  assert.equal(parseSheet({ items: [...ITEMS, ...FILLER] }), null);
  assert.equal(parseSheet(null), null);
});

test("a company that traded since the history ends takes the sheet's price", () => {
  const later = laterClose(sheet(), "HSG", { date: "2026-11-18", close: 55000 });
  assert.equal(later?.price, 41000);
  // When it traded is not stated, and is not made up.
  assert.equal(later?.date, null);
  assert.ok(Math.abs(later!.changePct! - -14.937) < 0.001);
});

test("the move is worked out, not taken at the daily limit", () => {
  assert.equal(laterClose(sheet(), "HUN", { date: "2026-10-01", close: 10 })?.changePct, 100);
});

test("a price that has not changed keeps its stored date", () => {
  assert.equal(laterClose(sheet(), "HSG", { date: "2026-11-18", close: 41000 }), null);
  assert.equal(laterClose(sheet(), "HSG", { date: "2026-11-18", close: 41000.004 }), null);
});

test("a session as recent as the sheet stands over it", () => {
  assert.equal(laterClose(sheet(), "KHAN", { date: "2026-12-30", close: 2420 }), null);
  assert.equal(laterClose(sheet(), "KHAN", { date: "2026-12-28", close: 2417 })?.date, "2026-12-30");
});

test("nothing is known of a company the sheet does not name", () => {
  assert.equal(laterClose(sheet(), "ALTT", { date: "2026-12-28", close: 4300 }), null);
  assert.equal(laterClose(null, "HSG", null), null);
});

/** The company list the same morning, which ends with the session before. */
const LISTED = [
  { code: 7, symbol: "HSG", closeDate: "2026-11-18T00:00:00", closePrice: 41000, preClosePrice: 48200, marketCap: 12127513000 },
  { code: 563, symbol: "KHAN", closeDate: "2026-12-28T00:00:00", closePrice: 2417, preClosePrice: 2428, marketCap: 4621782566000 },
  { code: 53, symbol: "DSS", closeDate: "2026-12-10T00:00:00", closePrice: 60, preClosePrice: 53, marketCap: 1 },
  { code: 997, symbol: "MFG", closeDate: "2026-12-28T00:00:00", closePrice: 1343, preClosePrice: 1333, marketCap: 67150000000 },
  { code: 9, symbol: "AND", closeDate: null, closePrice: null, preClosePrice: null, marketCap: null },
];

function list(): CompanySheet {
  const filler = FILLER.map(({ symbol }) => ({
    symbol, closeDate: "2026-10-01T00:00:00", closePrice: 100, preClosePrice: 100, marketCap: 1,
  }));
  const parsed = parseList([...LISTED, ...filler]);
  assert.ok(parsed);
  return parsed;
}

test("the list puts a day to the sheet's prices, and adds the funds", () => {
  assert.equal(list().day, "2026-12-28");
  assert.equal(list().rows.has("AND"), false);
  const both = combine(sheet(), list())!;
  assert.equal(both.day, "2026-12-30");
  assert.equal(both.rows.get("HSG")?.date, "2026-11-18");
  // Traded today: the sheet's price and day, not the list's of the 28th.
  assert.deepEqual([both.rows.get("KHAN")?.close, both.rows.get("KHAN")?.date], [2424, "2026-12-30"]);
  // The two disagree, so the list's day is not this price's.
  assert.deepEqual([both.rows.get("DSS")?.close, both.rows.get("DSS")?.date], [53, null]);
  assert.deepEqual([both.rows.get("MFG")?.close, both.rows.get("MFG")?.date], [1343, "2026-12-28"]);
});

test("either source stands in for the other", () => {
  assert.equal(combine(null, list())?.rows.get("MFG")?.close, 1343);
  assert.equal(combine(sheet(), null)?.rows.get("HSG")?.close, 41000);
  assert.equal(combine(null, null), null);
});

test("a dated price is later only when its day is", () => {
  const both = combine(sheet(), list());
  assert.equal(laterClose(both, "MFG", { date: "2026-11-19", close: 1280 })?.date, "2026-12-28");
  assert.equal(laterClose(both, "MFG", { date: "2026-12-28", close: 1343 }), null);
  // The same price on a later day is that day's: it traded, and did not move.
  assert.equal(laterClose(both, "MFG", { date: "2026-11-19", close: 1343 })?.date, "2026-12-28");
  assert.equal(laterClose(both, "HSG", { date: "2026-11-18", close: 55000 }), null);
});

test("only the newest finished session goes into the history", () => {
  const both = combine(sheet(), list())!;
  const during = newestCloses(both, "2026-12-29");
  assert.equal(during?.date, "2026-12-28");
  assert.deepEqual(during?.rows.map((row) => row.symbol), ["MFG"]);
  const after = newestCloses(both, "2026-12-30");
  assert.deepEqual(after?.rows.map((row) => row.symbol), ["KHAN"]);
  assert.equal(newestCloses(both, "2020-01-01"), null);
});

test("the market list shows the later price against the date it is after", () => {
  const security = {
    symbol: "HSG", name: "Хөсөг трейд ХК", classification: "II", companyCode: 7, status: "active",
  } as Security;
  const point = { companyCode: 7, date: "2026-11-18", close: 55000, previousClose: 55000, volume: 3 } as PricePoint;
  const row = __testing.buildRow(security, [point], undefined, sheet());
  assert.equal(row.lastPrice, 41000);
  assert.equal(row.change, -7200);
  assert.equal(row.lastDate, "2026-11-18");
  assert.equal(row.undated, true);
  assert.equal(row.sparkline.at(-1), 41000);
});
