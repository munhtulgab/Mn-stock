import { strict as assert } from "node:assert";
import { test } from "node:test";
import { laterClose, parseSheet, type CompanySheet } from "./companySheet";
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
