import assert from "node:assert/strict";
import { test } from "node:test";
import { bullShare, gainChart } from "./gainBars";

test("gains stand on the line and losses hang from it, to one scale", () => {
  const { zero, bars } = gainChart([100, -50, 25], 358);
  assert.ok(Math.abs(bars[0].y + bars[0].height - zero) < 1e-9);
  assert.equal(bars[1].y, zero);
  assert.ok(Math.abs(bars[0].height / bars[1].height - 2) < 1e-9);
  assert.ok(Math.abs(bars[0].height / bars[2].height - 4) < 1e-9);
});

test("no month leaves the space the bars are given", () => {
  for (const gains of [[5], [-5], [0, 0], [1e9, -1], [-1e9, 1], [3, 9, 27], [-3, -9]]) {
    for (const bar of gainChart(gains, 358).bars) {
      assert.ok(bar.y >= 15.9 && bar.y + bar.height <= 153.1, JSON.stringify({ gains, bar }));
      assert.ok(bar.height >= 2);
      assert.ok(bar.x >= 20 && bar.x + bar.width <= 338);
    }
  }
});

test("a shorter stage carries the same chart in proportion", () => {
  const full = gainChart([100, -50, 25], 358);
  const half = gainChart([100, -50, 25], 358, 143);
  assert.ok(Math.abs(half.zero - full.zero / 2) < 1e-9);
  full.bars.forEach((bar, i) => {
    assert.ok(Math.abs(half.bars[i].y - bar.y / 2) < 1e-9);
    assert.ok(Math.abs(half.bars[i].height - bar.height / 2) < 1e-9);
    assert.equal(half.bars[i].x, bar.x);
  });
});

test("an empty month has a line and no bars", () => {
  const chart = gainChart([], 358);
  assert.equal(chart.bars.length, 0);
  assert.ok(chart.right > chart.left);
});

test("the bull holds as much of the ground as the gains are of the day", () => {
  assert.equal(bullShare(90, 10), 0.9);
  assert.equal(bullShare(0, 10), 0);
  assert.equal(bullShare(0, 0), 0.5);
});
