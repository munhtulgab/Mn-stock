import assert from "node:assert/strict";
import { test } from "node:test";
import { __testing } from "./marketReview";

const { lastSessionBefore, furtherOn } = __testing;

/**
 * The day's card covers the last session that has closed, not the newest one
 * held. The exchange writes a session up the morning after it, so the report
 * beside the card is about the day before today; a card about today put two
 * different days side by side under one heading.
 */

type Close = { date: string; close: number; turnover: number };

/** Each company's closes, ascending, which is the order the review builds. */
function series(...dates: string[]): Close[] {
  return dates.map((date) => ({ date, close: 100, turnover: 1 }));
}

function held(...companies: Close[][]): Map<number, Close[]> {
  return new Map(companies.map((rows, i) => [i + 1, rows]));
}

test("takes the newest session before the day asked about", () => {
  const rows = held(series("2026-08-10", "2026-08-11", "2026-08-12"));
  assert.equal(lastSessionBefore(rows, "2026-08-13"), "2026-08-12");
});

test("today's own session is never the day's card", () => {
  // The live feed appends today while the market is open and after it shuts.
  const rows = held(series("2026-08-11", "2026-08-12", "2026-08-13"));
  assert.equal(lastSessionBefore(rows, "2026-08-13"), "2026-08-12");
});

test("on a Monday it reaches back over the weekend to Friday", () => {
  // 2026-08-07 is a Friday, 2026-08-10 the Monday after it.
  const rows = held(series("2026-08-05", "2026-08-06", "2026-08-07"));
  assert.equal(lastSessionBefore(rows, "2026-08-10"), "2026-08-07");
});

test("the newest across companies wins, not the first one found", () => {
  // A company that last traded on the 6th must not date the whole card.
  const rows = held(
    series("2026-08-05", "2026-08-06"),
    series("2026-08-05", "2026-08-12"),
    series("2026-08-07"),
  );
  assert.equal(lastSessionBefore(rows, "2026-08-13"), "2026-08-12");
});

test("nothing before the day is null rather than a guess", () => {
  const rows = held(series("2026-08-13"), series("2026-08-13"));
  assert.equal(lastSessionBefore(rows, "2026-08-13"), null);
});

test("no prices at all is null", () => {
  assert.equal(lastSessionBefore(new Map(), "2026-08-13"), null);
});

/* ---------------------------------------------------------------------- */

/** A day's card, reduced to the one field the hold is decided on. */
function day(to: string) {
  return {
    from: to,
    to,
    sessions: 1,
    traded: 40,
    turnover: 1_000,
    gainers: [],
    losers: [],
    indices: [],
  };
}

/** The session a hold settled on, which every case below but one has. */
function settled(review: ReturnType<typeof furtherOn>) {
  assert.ok(review, "expected a card, got none");
  return review;
}

test("the day's card does not fall back to an earlier session", () => {
  // The morning reading with no live feed to cover the store's lag: what was
  // built is a session short of what was already being shown.
  assert.equal(settled(furtherOn(day("2026-09-11"), day("2026-09-10"))).to, "2026-09-11");
});

test("a newer session always replaces the one held", () => {
  assert.equal(settled(furtherOn(day("2026-09-10"), day("2026-09-11"))).to, "2026-09-11");
});

test("rebuilding the same session takes the fresh figures", () => {
  // Same day, but the store has since caught up with companies the live feed
  // never named, so the fresh one is the fuller count.
  const held = { ...day("2026-09-11"), traded: 12 };
  const rebuilt = { ...day("2026-09-11"), traded: 47 };
  assert.equal(settled(furtherOn(held, rebuilt)).traded, 47);
});

test("nothing held yet is whatever was built", () => {
  assert.equal(settled(furtherOn(null, day("2026-09-11"))).to, "2026-09-11");
  assert.equal(settled(furtherOn(undefined, day("2026-09-11"))).to, "2026-09-11");
});

test("a build that found no session keeps the card already shown", () => {
  // Not an empty card: the session it describes closed and is still the last
  // one that did.
  assert.equal(settled(furtherOn(day("2026-09-11"), null)).to, "2026-09-11");
  assert.equal(furtherOn(null, null), null);
});

/* ---------------------------------------------------------------------- */

const { buildReview } = __testing;

function close(date: string, price: number, previousClose?: number) {
  return { date, close: price, turnover: 1_000, previousClose };
}

test("a session's move is measured from the close the exchange states with it", () => {
  // Five weeks of sessions are missing between the two rows. Measured from
  // the last close held the day reads +31%; the session itself fell.
  const rows = held([close("2026-11-19", 620), close("2026-12-28", 815, 818)]);
  const review = buildReview(rows, new Map(), "2026-12-28", "2026-12-28", []);
  assert.ok(review);
  assert.equal(review.gainers.length, 0);
  assert.equal(review.losers[0].from, 818);
  assert.ok(Math.abs(review.losers[0].changePct - -0.3667) < 0.001);
});

test("the stored close stands in where the exchange states none", () => {
  const rows = held([close("2026-12-25", 100), close("2026-12-28", 110, 0)]);
  const review = buildReview(rows, new Map(), "2026-12-28", "2026-12-28", []);
  assert.equal(review?.gainers[0].from, 100);
});

test("a month whose closes stop on the 19th says which day it falls short of", () => {
  const rows = held([close("2026-11-02", 100, 99), close("2026-11-19", 105, 104)]);
  const review = buildReview(rows, new Map(), "2026-11-01", "2026-11-30", []);
  assert.equal(review?.to, "2026-11-19");
  assert.equal(review?.cutShortOf, "2026-11-30");
});

test("a holiday at the end of a period is not a period cut short", () => {
  // Wednesday to Friday off, which is as long as the exchange closes for.
  const rows = held([close("2026-12-21", 100, 99), close("2026-12-22", 105, 100)]);
  const review = buildReview(rows, new Map(), "2026-12-21", "2026-12-27", []);
  assert.equal(review?.cutShortOf, undefined);
});
