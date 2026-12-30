import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHistory, type ListedSession } from "./bbe/history";
import { eitherAccount, yearsFrom, type Dividend } from "./dividends";
import { agrees, dueNow, missingSessions, unreadOf } from "./priceFill";

/** Cut from stock.bbe.mn/Home/Stock/APU as it was served on 30 December 2026. */
const row = (cells: string[]) =>
  `<tr>\n<td>${cells[0]}</td>\n${cells
    .slice(1)
    .map((cell) => `<td class="text-right text-danger">${cell}</td>`)
    .join("\n")}\n</tr>`;
const PAGE = `<html><head><title>АПУ (APU)</title></head><body>
<table class="table table-bordered table-hover" id="TradeHistroy">
<thead class="m-0 p-0"><tr class=" m-0 p-0"><th>Өдөр</th><th>Нээлт</th></tr></thead><tbody>
${row(["2026-12-28", "1,069.00", "1,092.00", "1,057.00", "1,061.00", "1,070.00", "9.00", "0.85%", "50,475", "54,029,479"])}
${row(["2026-12-25", "1,069.00", "1,075.00", "1,053.00", "1,069.00", "1,061.00", "-8.00", "-0.75%", "25,678", "27,343,076"])}
${row(["2026-12-24", "0.00", "0.00", "0.00", "1,068.00", "1,069.00", "1.00", "0.09%", "0", "0"])}
</tbody></table>
<table class="table table-bordered table-hover" id="DividendHistory">
<thead><tr><th>№</th><th>Шийдвэрийн огноо</th></tr></thead><tbody>
<tr><td>1.</td><td>2026-08-18</td><td>2026-09-03</td><td>2026-12-31</td><td>80.00</td><td>85,134,524,240.00</td><td>-</td></tr>
<tr><td>4.</td><td>2025-02-11</td><td>2025-04-04</td><td>2025-08-19</td><td>65.00</td><td>69,171,800,945.00</td><td>-</td></tr>
<tr><td>5.</td><td>2024-08-01</td><td>2024-08-20</td><td>2025-02-10</td><td>55.00</td><td>58,529,985,415.00</td><td>-</td></tr>
<tr><td>6.</td><td>2024-02-16</td><td>2024-04-12</td><td>2024-12-31</td><td>44.00</td><td>46,770,888,692.00</td><td>-</td></tr>
</tbody></table></body></html>`;

test("a company's page gives its sessions and its dividends, oldest first", () => {
  const history = parseHistory(PAGE, "APU");
  assert.ok(history);
  // The day nothing changed hands is not a session.
  assert.deepEqual(history.sessions.map((s) => s.date), ["2026-12-25", "2026-12-28"]);
  assert.deepEqual(history.sessions[1], {
    date: "2026-12-28", open: 1069, high: 1092, low: 1057, previousClose: 1061, close: 1070,
    volume: 50475, turnover: 54029479,
  });
  assert.deepEqual(history.dividends[0], { date: "2024-02-16", amount: 44 });
  assert.equal(history.dividends.length, 4);
});

test("the front page, served for a ticker the site does not know, is nobody's history", () => {
  assert.equal(parseHistory("<title>Ханшийн мэдээ /2026-12-28/</title>", "DUS"), null);
  assert.equal(parseHistory(PAGE, "AP"), null);
});

const session = (date: string, close: number, previousClose = close): ListedSession => ({
  date, close, previousClose, open: close, high: close, low: close, volume: 10, turnover: close * 10,
});

test("the gap is filled, and what is held in full is left as it is", () => {
  const held = [
    { date: "2026-11-19", close: 989.78, volume: 0, provisional: true },
    { date: "2026-12-28", close: 980, volume: 5, provisional: true },
    { date: "2026-11-18", close: 987.87, volume: 9 },
  ];
  const sessions = ["2026-10-01", "2026-11-18", "2026-11-19", "2026-11-20", "2026-12-25", "2026-12-28", "2026-12-30"]
    .map((date) => session(date, 990));
  const points = missingSessions(4004, held, sessions, "2026-10-21", "2026-12-29");
  // The bare close of the 19th gets the rest of its day; today is not over.
  assert.deepEqual(points.map((p) => p.date), ["2026-11-19", "2026-11-20", "2026-12-25"]);
  assert.equal(points[0].provisional, true);
  assert.equal(points[0].vwap, 990);
});

test("a page that tells another story is not let in", () => {
  const held = [{ date: "2026-11-18", close: 100 }, { date: "2026-11-19", close: 101 }];
  const rest = session("2026-11-20", 104, 101);
  assert.equal(agrees(held, [session("2026-11-18", 100), session("2026-11-19", 101.05), rest]), true);
  assert.equal(agrees(held, [session("2026-11-18", 10), session("2026-11-19", 10.1), rest]), false);
  // Nothing in common: the next session has to follow from the last close held.
  assert.equal(agrees([{ date: "2026-09-02", close: 101 }], [rest]), true);
  assert.equal(agrees([{ date: "2026-09-02", close: 50 }], [rest]), false);
  assert.equal(agrees([], [rest]), true);
});

test("a page is asked for where something is missing", () => {
  const company = (companyCode: number, symbol: string, classification = "I") => ({
    companyCode, symbol, classification,
  });
  const active = [
    company(1, "FTI", "fund"), company(2, "APU"), company(3, "BDL"), company(4, "MFC"), company(5, "OLD"),
  ];
  const today = "2026-12-30";
  const readOn = { 1: today, 2: today, 3: today, 4: today, 5: "2026-12-01" };
  const latest = new Map([
    [1, { date: "2026-12-28", close: 1, volume: 5 }],
    [2, { date: "2026-12-28", close: 1, volume: 5 }],
    [3, { date: "2026-12-10", close: 1, volume: 5 }],
    [4, { date: "2026-12-28", close: 1, volume: 0, provisional: true }],
    [5, { date: "2026-12-28", close: 1, volume: 5 }],
  ]);
  const traded = new Map([["APU", today], ["BDL", "2026-12-25"], ["MFC", "2026-12-28"]]);
  assert.deepEqual(
    dueNow(active, readOn, latest, traded, today).map((c) => c.symbol),
    ["FTI", "BDL", "MFC", "OLD"],
  );
});

test("a page that failed is left until tomorrow", () => {
  const active = [{ companyCode: 1 }, { companyCode: 2 }, { companyCode: 3 }];
  const state = { readOn: { 1: "2026-12-30" }, failedOn: { 2: "2026-12-30" } };
  assert.deepEqual(unreadOf(active, state, "2026-12-30").map((c) => c.companyCode), [3]);
  assert.deepEqual(unreadOf(active, state, "2026-12-31").map((c) => c.companyCode), [2, 3]);
});

test("a payout belongs to the year whose profit it was", () => {
  const years = yearsFrom(parseHistory(PAGE, "APU")!.dividends, "u");
  // 55₮ in August 2024 and 65₮ in February 2025: what the exchange's notices
  // give as 2024.
  assert.deepEqual(
    years.map(({ year, amount, payments, date }) => [year, amount, payments, date]),
    [[2026, 80, 1, "2026-08-18"], [2024, 120, 2, "2025-02-11"], [2023, 44, 1, "2024-02-16"]],
  );
});

test("two accounts of a year are never added together", () => {
  const year = (payments: number, amount: number, url: string): Dividend => ({
    year: 2025, amount, payments, yieldPct: null, url, date: "2026-02-12",
  });
  assert.equal(eitherAccount([year(1, 65, "notice")], [year(2, 130, "list")])[0].amount, 130);
  assert.equal(eitherAccount([year(2, 130, "notice")], [year(2, 130, "list")])[0].url, "notice");
  assert.equal(eitherAccount([], [year(2, 130, "list")]).length, 1);
});
