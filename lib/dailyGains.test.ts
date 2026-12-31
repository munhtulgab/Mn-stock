import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyGains, endingWith, type GainClose, type GainTrade } from "./dailyGains";

const FROM = "2026-12-02";

function close(companyCode: number, date: string, price: number, previousClose = 0): GainClose {
  return { companyCode, date, close: price, previousClose };
}

function buy(companyCode: number, date: string, quantity: number, total: number): GainTrade {
  return { companyCode, date, side: "BUY", quantity, total };
}

function run(held: [number, number][], closes: GainClose[], trades: GainTrade[] = []) {
  return dailyGains({ held: new Map(held), closes, trades, from: FROM });
}

test("a day gains what the shares moved from the close before it", () => {
  const days = run([[1, 10]], [
    close(1, "2026-12-01", 100),
    close(1, "2026-12-02", 110),
    close(1, "2026-12-03", 105),
  ]);
  assert.deepEqual(days, [
    { date: "2026-12-02", gain: 100 },
    { date: "2026-12-03", gain: -50 },
  ]);
});

test("shares bought in the month gain nothing before they were bought", () => {
  // 10 held now, 4 of them bought on the 3rd at 105 a share and 1% on top.
  const days = run(
    [[1, 10]],
    [close(1, "2026-12-01", 100), close(1, "2026-12-02", 110), close(1, "2026-12-03", 120)],
    [buy(1, "2026-12-03", 4, 424.2)],
  );
  assert.equal(days[0].gain, 6 * 10);
  // The six already held rose 10 each; the four are worth 480 and cost 424.20.
  assert.ok(Math.abs(days[1].gain - (60 + 480 - 424.2)) < 1e-9);
});

test("selling is not a loss, only what the sale missed of the close", () => {
  const days = run(
    [],
    [close(1, "2026-12-01", 100), close(1, "2026-12-02", 110)],
    [{ companyCode: 1, date: "2026-12-02", side: "SELL", quantity: 5, total: 544.5 }],
  );
  assert.ok(Math.abs(days[0].gain - (544.5 - 500)) < 1e-9);
});

test("the month's gains add up to the value it ended with, less the money put in", () => {
  const closes = [
    close(1, "2026-12-01", 100),
    close(1, "2026-12-02", 104),
    close(1, "2026-12-03", 99),
    close(1, "2026-12-04", 121),
    close(2, "2026-12-01", 20),
    close(2, "2026-12-03", 23),
  ];
  const days = run([[1, 12], [2, 50]], closes, [
    buy(1, "2026-12-03", 2, 203),
    buy(2, "2026-12-04", 10, 231),
  ]);
  const total = days.reduce((sum, d) => sum + d.gain, 0);
  const began = 10 * 100 + 40 * 20;
  const ended = 12 * 121 + 50 * 23;
  assert.ok(Math.abs(total - (ended - began - 203 - 231)) < 1e-9);
});

test("a company that did not trade that day keeps its last close", () => {
  const days = run([[1, 1], [2, 1]], [
    close(1, "2026-12-01", 100),
    close(2, "2026-12-01", 50),
    close(1, "2026-12-02", 101),
    close(1, "2026-12-03", 102),
    close(2, "2026-12-03", 60),
  ]);
  assert.deepEqual(days.map((d) => d.gain), [1, 11]);
});

test("a first close on file is measured from the one it states", () => {
  assert.deepEqual(run([[1, 2]], [close(1, "2026-12-02", 110, 100)]), [
    { date: "2026-12-02", gain: 20 },
  ]);
});

test("shares with no price anywhere, and orders the holding does not explain, are left out", () => {
  // 9 is owned and never traded; 1 has a purchase bigger than what is held.
  const days = run(
    [[9, 1072], [1, 3]],
    [close(1, "2026-12-01", 100), close(1, "2026-12-02", 100), close(1, "2026-12-03", 110)],
    [buy(1, "2026-12-02", 5, 500)],
  );
  assert.equal(days.length, 2);
  assert.ok(days.every((d) => Number.isFinite(d.gain)));
});

test("the last bar is the figure the card states, whether or not its close is stored", () => {
  const days = [
    { date: "2026-11-20", gain: 1 },
    { date: "2026-12-02", gain: 2 },
    { date: "2026-12-30", gain: 3 },
    { date: "2026-12-31", gain: 4 },
  ];
  // Stored already: replaced. Thirty days ending on the 31st begin on the 2nd.
  assert.deepEqual(endingWith(days, "2026-12-31", 40), [
    { date: "2026-12-02", gain: 2 },
    { date: "2026-12-30", gain: 3 },
    { date: "2026-12-31", gain: 40 },
  ]);
  // Not stored yet: added.
  assert.equal(endingWith(days.slice(0, 3), "2026-12-31", 40).at(-1)?.gain, 40);
  // No session known: the newest day on file is it.
  assert.equal(endingWith(days, null, 40).at(-1)?.date, "2026-12-31");
  assert.deepEqual(endingWith([], null, 0), []);
});
