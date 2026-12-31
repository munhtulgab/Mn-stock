/**
 * Where each day's bar stands behind the bull and the bear.
 *
 * Kept apart from both of the things that draw it — the 3D stage, and the
 * plain bars shown until that has loaded or where it cannot run — so they
 * cannot place the same day in two different spots.
 */

/**
 * The height the figures below are given at, in CSS pixels. A stage of any
 * other height — a phone's is shorter — has everything on it in proportion.
 */
export const STAGE_HEIGHT = 286;

/** The space from the card's edge to the first and the last bar. */
const SIDE = 20;
/** The rows the tallest gain and the deepest loss may reach. */
const TOP = 16;
const BOTTOM = 151;
/** How much of its column a bar fills, and the widest one gets: a card with
    a week on it is still a chart and not five slabs. */
const BODY = 0.7;
const WIDEST = 36;
/** A day that went nowhere is still a day. */
const LEAST = 2;

export interface GainBar {
  x: number;
  y: number;
  width: number;
  height: number;
  rose: boolean;
}

export interface GainChart {
  /** The row of the line that gains stand on and losses hang from. */
  zero: number;
  left: number;
  right: number;
  bars: GainBar[];
}

export function gainChart(gains: number[], width: number, height = STAGE_HEIGHT): GainChart {
  const part = height / STAGE_HEIGHT;
  const topmost = TOP * part;
  const lowest = BOTTOM * part;
  const best = Math.max(0, ...gains);
  const worst = -Math.min(0, ...gains);
  // The line sits where the month's own best and worst put it, within reason:
  // too high and the gains have no room, too low and the losses hang behind
  // the animals.
  const share = best + worst > 0 ? best / (best + worst) : 1;
  const zero = Math.min(120 * part, Math.max(44 * part, topmost + (lowest - topmost) * share));
  const scale = Math.min(
    best > 0 ? (zero - topmost) / best : Infinity,
    worst > 0 ? (lowest - zero) / worst : Infinity,
  );
  const left = SIDE;
  const right = Math.max(left, width - SIDE);
  const column = (right - left) / Math.max(1, gains.length);
  const body = Math.min(WIDEST, column * BODY);

  return {
    zero,
    left,
    right,
    bars: gains.map((gain, i) => {
      const rose = gain >= 0;
      const tall = Number.isFinite(scale) ? Math.abs(gain) * scale : 0;
      const drawn = Math.max(LEAST, tall);
      return {
        x: left + column * (i + 0.5) - body / 2,
        y: rose ? zero - drawn : zero,
        width: body,
        height: drawn,
        rose,
      };
    }),
  };
}

/**
 * How far the bull has driven the bear: 1 where everything held rose today,
 * 0 where everything fell, and the middle where nothing moved.
 */
export function bullShare(up: number, down: number): number {
  return up + down > 0 ? up / (up + down) : 0.5;
}
