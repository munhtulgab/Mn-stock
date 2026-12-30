import assert from "node:assert/strict";
import { test } from "node:test";
import { closedLevels, missingCloses } from "./indexHistory";
import { parseIndexCloses } from "./marketinfo/indexHistory";
import { __testing as cards, type MarketIndexView } from "./indices";
import { __testing as review } from "./marketReview";
import type { LiveIndex } from "./marketinfo/indices";
import type { IndexKey } from "./mse/indices";

const top20: LiveIndex = {
  key: "top20",
  value: 69420.03,
  previousClose: 69054.56,
  change: 365.47,
  changePct: 0.53,
  high: 70039.7,
  low: 68521.53,
  date: "2026-12-28",
};
const live = (index: LiveIndex = top20) => new Map<IndexKey, LiveIndex>([["top20", index]]);

test("a session's level is kept once it is over, under the day the feed gave it", () => {
  const point = { key: "top20", date: "2026-12-28", value: 69420.03, high: 70039.7, low: 68521.53 };
  assert.deepEqual(closedLevels(live(), new Date("2026-12-28T04:30:00Z")), [], "12:30, trading");
  assert.deepEqual(closedLevels(live(), new Date("2026-12-28T10:00:00Z")), [point], "18:00");
  assert.deepEqual(closedLevels(live(), new Date("2026-12-29T00:00:00Z")), [point], "08:00 the day after");
});

test("a day the index did not move at all is not a session", () => {
  const still = { ...top20, value: 69054.56, date: "2026-12-29" };
  assert.deepEqual(closedLevels(live(still), new Date("2026-12-29T10:00:00Z")), []);
});

const card = (date: string, sparkline: number[]): MarketIndexView => ({
  key: "top20",
  label: "TOP-20",
  value: sparkline.at(-1)!,
  date,
  change: null,
  changePct: null,
  sparkline,
});

test("a recent trend line carries on to the running level", () => {
  const [next] = cards.cardsFrom([card("2026-12-25", [1, 2, 3])], live());
  assert.deepEqual(next.sparkline, [1, 2, 3, 69420.03]);
  const [same] = cards.cardsFrom([card("2026-12-28", [1, 2, 3])], live());
  assert.deepEqual(same.sparkline, [1, 2, 69420.03]);
});

test("a line that stopped weeks ago is not joined to today", () => {
  const [fresh] = cards.cardsFrom([card("2026-10-19", [1, 2, 3])], live());
  assert.deepEqual(fresh.sparkline, [69054.56, 69420.03]);
  const [held] = cards.cardsFrom([card("2026-10-19", [1, 2, 3])], live(), {
    top20: [
      { date: "2026-12-24", value: 10, high: 10, low: 10 },
      { date: "2026-12-28", value: 11, high: 11, low: 11 },
    ],
  });
  assert.deepEqual(held.sparkline, [10, 69420.03]);
});

test("without the feed the stored cards stand", () => {
  const stored = [card("2026-12-25", [1, 2, 3])];
  assert.deepEqual(cards.cardsFrom(stored, new Map()), stored);
});

test("the first session held is measured from the close the feed states", () => {
  const series = review.withLiveIndexLevels({}, live());
  assert.deepEqual(review.indexMoves(series, "2026-12-28", "2026-12-28"), [
    { label: "TOP-20", from: 69054.56, to: 69420.03, changePct: ((69420.03 - 69054.56) / 69054.56) * 100 },
  ]);
});

test("a period the history does not reach back to states no move", () => {
  const series = review.withLiveIndexLevels({}, live());
  assert.deepEqual(review.indexMoves(series, "2026-12-01", "2026-12-31"), []);
});

/** As service.marketinfo.mn serves them: nearly in order, one level a day. */
const CLOSES = [
  { ognoo: "2026-12-22T00:00:00", value: 68656.58, name: "TOP20" },
  { ognoo: "2026-12-24T00:00:00", value: 69059.17, name: "TOP20" },
  { ognoo: "2026-12-23T00:00:00", value: 68733.39, name: "TOP20" },
  { ognoo: "2026-12-25T00:00:00", value: 69054.56, name: "TOP20" },
  { ognoo: "2026-12-28T00:00:00", value: 69420.03, name: "TOP20" },
];

test("marketinfo's closes are put in order", () => {
  assert.deepEqual(
    parseIndexCloses(CLOSES).map((point) => point.date.slice(8)),
    ["22", "23", "24", "25", "28"],
  );
  assert.deepEqual(parseIndexCloses({ error: 1 }), []);
});

test("a level no session could have reached and come back from is left out", () => {
  const rows = CLOSES.map((row) => (row.value === 69059.17 ? { ...row, value: 6905.92 } : row));
  assert.deepEqual(
    parseIndexCloses(rows).map((point) => point.date.slice(8)),
    ["22", "23", "25", "28"],
  );
});

test("only sessions that are over and not held are filled in", () => {
  const filled = missingCloses(
    "top20",
    parseIndexCloses(CLOSES),
    new Set(["2026-12-22", "2026-12-24"]),
    new Date("2026-12-28T02:00:00Z"),
  );
  assert.deepEqual(filled[0], {
    key: "top20", date: "2026-12-23", value: 68733.39, high: 68733.39, low: 68733.39,
  });
  assert.deepEqual(filled.map((point) => point.date.slice(8)), ["23", "25"]);
});

test("the history draws the line once it is the longer", () => {
  const points = [10, 11, 12, 13].map((value, i) => ({
    date: `2026-12-2${i + 2}`, value, high: value, low: value,
  }));
  const [drawn] = cards.cardsFrom([card("2026-12-25", [7, 8])], live(), { top20: points });
  assert.deepEqual(drawn.sparkline, [10, 11, 12, 13, 69420.03]);
});

test("a week no closes are held for is told by its indices", () => {
  const point = (date: string, value: number) => ({ date, value, high: value, low: value });
  const series = {
    top20: [point("2026-12-18", 100), point("2026-12-21", 101), point("2026-12-25", 102)],
  };
  const moves = review.indexMoves(series, "2026-12-21", "2026-12-27");
  const week = review.indexReview(series, "2026-12-21", "2026-12-27", moves);
  assert.equal(week?.indicesOnly, true);
  assert.deepEqual([week?.from, week?.to, week?.sessions], ["2026-12-21", "2026-12-25", 2]);
  assert.equal(week?.indices[0].changePct, 2);
  assert.equal(review.indexReview(series, "2027-01-04", "2027-01-10", []), null);
});
