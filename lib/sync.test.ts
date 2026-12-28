import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveQuote } from "./marketinfo/quotes";
import { __testing } from "./sync";

const {
  headingSessionDay,
  liveSessionPoint,
  stillPending,
  needsCatchUp,
  prune,
  CATCH_UP_SHARE,
  RECENT_SHARE,
  PRICE_SHARE,
  FETCH_CONCURRENCY,
  inParallel,
  recentlyTraded,
} = __testing;

/**
 * A company is "behind" when the live feed quotes it for a session the stored
 * history has not reached. Re-reading its history usually fixes that. For
 * four companies it never did — the exchange had not published those sessions
 * to its open-data portal — so they were re-read on every run, took the whole
 * price budget, and the rotation that keeps the dormant end of the market
 * fresh never got to run at all: its cursor sat on 83 of 162 across every run
 * measured.
 */

const mib = { companyCode: 517, symbol: "MIB", quotedDate: "2026-08-13" };

test("a company not read for this session is worth reading", () => {
  assert.equal(needsCatchUp(mib, {}), true);
});

test("read for this session already, so not again", () => {
  assert.equal(needsCatchUp(mib, { 517: "2026-08-13" }), false);
});

test("a newer session is a new reason to ask", () => {
  // Yesterday's attempt says nothing about whether today's has been filed.
  assert.equal(needsCatchUp(mib, { 517: "2026-08-12" }), true);
});

test("another company's record does not stand in for this one", () => {
  assert.equal(needsCatchUp(mib, { 90: "2026-08-13" }), true);
});

test("the record forgets companies that have left the exchange", () => {
  const kept = prune(
    { 90: "2026-08-13", 517: "2026-08-13" },
    [{ companyCode: 90 }],
  );
  assert.deepEqual(kept, { 90: "2026-08-13" });
});

test("the catch-up cannot take the whole price budget", () => {
  // The starvation this fixes: whatever share the catch-up gets, something
  // has to be left for the rotation.
  assert.ok(CATCH_UP_SHARE > 0 && CATCH_UP_SHARE < 0.6);
});

test("each phase stops before the next one's deadline", () => {
  // Four phases out of one budget: the catch-up, the companies that actually
  // traded, the rotation over everything else, and financials. Each must
  // leave the next something or the last of them never runs at all.
  assert.ok(CATCH_UP_SHARE > 0);
  assert.ok(CATCH_UP_SHARE < RECENT_SHARE);
  assert.ok(RECENT_SHARE < PRICE_SHARE);
  assert.ok(PRICE_SHARE < 1);
});

test("the session gets the most of any phase", () => {
  // Keeping up with the exchange is the job; the rest is housekeeping.
  const session = RECENT_SHARE - CATCH_UP_SHARE;
  assert.ok(session > CATCH_UP_SHARE);
  assert.ok(session > PRICE_SHARE - RECENT_SHARE);
  assert.ok(session > 1 - PRICE_SHARE);
});

/**
 * Which companies a run spends its budget on.
 *
 * The exchange publishes a close for the fifty-odd securities that traded
 * that day, and those are also the ones a reader is looking at. Reading the
 * whole four hundred in company-code order means the fifty wait behind
 * securities that have not printed in months.
 */
const listed = [
  { companyCode: 1, symbol: "AAA" },
  { companyCode: 2, symbol: "BBB" },
  { companyCode: 3, symbol: "CCC" },
  { companyCode: 4, symbol: "DDD" },
];
const traded = new Map([
  [1, "2026-01-04"],
  [2, "2026-09-17"],
  [3, "2026-06-30"],
  // 4 has never traded at all.
]);

test("the companies that traded most recently come first", () => {
  assert.deepEqual(
    recentlyTraded(listed, traded, 3).map((c) => c.symbol),
    ["BBB", "CCC", "AAA"],
  );
});

test("a company that has never traded is not in the queue at all", () => {
  // It has no close to be behind on, and the rotation will reach it.
  assert.ok(!recentlyTraded(listed, traded, 4).some((c) => c.symbol === "DDD"));
});

test("the queue is capped", () => {
  assert.equal(recentlyTraded(listed, traded, 2).length, 2);
});

test("the order does not depend on the order it was listed in", () => {
  const shuffled = [listed[3], listed[1], listed[0], listed[2]];
  assert.deepEqual(
    recentlyTraded(shuffled, traded, 3).map((c) => c.symbol),
    ["BBB", "CCC", "AAA"],
  );
});

/**
 * Reading several histories at once is the difference between covering a
 * session in a run and covering seven companies in it: one `tradeinfo` page
 * takes between two and three seconds, measured, and the exchange prints for
 * about fifty securities a day.
 */
test("the pool runs several at once and reports what it started", async () => {
  const started: number[] = [];
  let peak = 0;
  let inFlight = 0;
  const count = await inParallel([1, 2, 3, 4, 5, 6, 7, 8], 3, Date.now() + 10_000,
    async (n) => {
      started.push(n);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });
  assert.equal(count, 8);
  assert.equal(started.length, 8);
  assert.equal(peak, 3);
});

test("the pool stops at its deadline and says how far it got", async () => {
  const done: number[] = [];
  const count = await inParallel([1, 2, 3, 4, 5, 6, 7, 8], 1, Date.now() + 25,
    async (n) => {
      done.push(n);
      await new Promise((r) => setTimeout(r, 10));
    });
  assert.ok(count < 8, `expected to run out of time, got ${count}`);
  // What it reports is what it started, which is what a cursor advances by:
  // nothing before that point is left for the next run to repeat.
  assert.equal(count, done.length);
});

test("an empty list is not a stalled pool", async () => {
  assert.equal(await inParallel([], FETCH_CONCURRENCY, Date.now() + 1000, async () => {}), 0);
});

test("one that throws does not take the rest of the run with it", async () => {
  const seen: number[] = [];
  const count = await inParallel([1, 2, 3], 2, Date.now() + 10_000, async (n) => {
    try {
      if (n === 2) throw new Error("the exchange said 500");
    } catch {
      // the caller's own catch, as `readPrices` has
    }
    seen.push(n);
  });
  assert.equal(count, 3);
  assert.deepEqual(seen.sort(), [1, 2, 3]);
});

/* --------------------------------------------------- provisional sessions */

test("the heading is filed under today after the bell, the last weekday before the open", () => {
  // 2026-10-01 was a Thursday; 2026-10-05 a Monday.
  assert.equal(headingSessionDay(new Date("2026-10-01T03:30:00Z")), null, "11:30, trading");
  assert.equal(headingSessionDay(new Date("2026-10-01T05:00:00Z")), "2026-10-01", "13:00");
  assert.equal(headingSessionDay(new Date("2026-10-01T15:59:00Z")), "2026-10-01", "23:59");
  assert.equal(headingSessionDay(new Date("2026-10-02T00:00:00Z")), "2026-10-01", "Fri 08:00");
  assert.equal(headingSessionDay(new Date("2026-10-03T08:00:00Z")), "2026-10-02", "Saturday");
  assert.equal(headingSessionDay(new Date("2026-10-05T00:00:00Z")), "2026-10-02", "Mon 08:00");
  assert.equal(headingSessionDay(new Date("2026-10-05T01:59:00Z")), "2026-10-02", "Mon 09:59");
  assert.equal(headingSessionDay(new Date("2026-10-05T02:00:00Z")), null, "Mon 10:00");
});

test("a provisional session waits until the table reaches its day", () => {
  const prov = { date: "2026-10-01", close: 5275, previousClose: 4894 };
  assert.equal(stillPending(prov, { date: "2026-09-30", close: 4894, previousClose: 4900 }), true);
  assert.equal(stillPending(prov, { date: "2026-10-01", close: 5275, previousClose: 4894 }), false);
  assert.equal(stillPending(prov, { date: "2026-10-02", close: 5300, previousClose: 5275 }), false);
  assert.equal(stillPending(prov, null), true);
});

test("a provisional session the table publishes under an earlier date is dropped", () => {
  // Stamped 1 October while the table was two days behind; it was the 30th.
  const prov = { date: "2026-10-01", close: 4894, previousClose: 4900 };
  assert.equal(stillPending(prov, { date: "2026-09-30", close: 4894, previousClose: 4900 }), false);
});

test("two flat sessions running are two sessions when the feed dated them", () => {
  const published = { date: "2026-12-17", close: 1000, previousClose: 1000 };
  const heading = { date: "2026-12-18", close: 1000, previousClose: 1000, volume: 0 };
  assert.equal(stillPending(heading, published), false, "the heading states no date");
  assert.equal(stillPending({ ...heading, volume: 340 }, published), true);
});

/* ---------------------------------------------- sessions from the live feed */

const apu: LiveQuote = {
  symbol: "APU",
  companyCode: 90,
  price: 1070,
  lastTrade: 1069,
  previousClose: 1061,
  changePct: 0.85,
  open: 1069,
  high: 1092,
  low: 1057,
  vwap: 1070.42,
  volume: 50475,
  turnover: 54029479,
  trades: 395,
  bid: null,
  ask: null,
  bidQty: null,
  askQty: null,
  bidVwap: null,
  askVwap: null,
  bookSymbol: "APU-O-0000",
  at: "2026-12-28T12:59:20+08:00",
};
const evening = new Date("2026-12-28T10:00:00Z"); // 18:00, the evening cron

test("a finished session is stored whole, and as provisional", () => {
  assert.deepEqual(liveSessionPoint(apu, evening), {
    companyCode: 90,
    date: "2026-12-28",
    open: 1069,
    close: 1070,
    high: 1092,
    low: 1057,
    vwap: 1070.42,
    volume: 50475,
    turnover: 54029479,
    trades: 395,
    previousClose: 1061,
    provisional: true,
  });
});

test("a running price is not a close", () => {
  assert.equal(liveSessionPoint(apu, new Date("2026-12-28T04:59:00Z")), null, "12:59");
  assert.ok(liveSessionPoint(apu, new Date("2026-12-28T05:00:00Z")), "13:00");
});

test("the morning after, the session keeps the date the feed gave it", () => {
  const point = liveSessionPoint(apu, new Date("2026-12-29T00:00:00Z"));
  assert.equal(point?.date, "2026-12-28");
});

test("a security that did not trade, or states no date, has no session", () => {
  assert.equal(liveSessionPoint({ ...apu, volume: 0 }, evening), null);
  assert.equal(liveSessionPoint({ ...apu, volume: null }, evening), null);
  assert.equal(liveSessionPoint({ ...apu, price: null }, evening), null);
  assert.equal(liveSessionPoint({ ...apu, at: null }, evening), null);
  assert.equal(liveSessionPoint({ ...apu, bookSymbol: null }, evening), null, "dated by the clock");
  assert.equal(liveSessionPoint({ ...apu, at: "2026-12-29T10:00:00+08:00" }, evening), null);
});
