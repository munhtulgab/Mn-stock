import assert from "node:assert/strict";
import { test } from "node:test";
import { closedLevels } from "./indexHistory";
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
