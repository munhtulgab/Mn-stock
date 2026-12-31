/**
 * Money and percentage figures, with the whole number set heavier and larger
 * than the decimals so a column of them scans at a glance.
 */
export function splitFigure(value: number, digits: number): { whole: string; frac: string } {
  const text = Math.abs(value).toLocaleString("mn-MN", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const dot = text.lastIndexOf(".");
  return dot === -1
    ? { whole: text, frac: "" }
    : { whole: text.slice(0, dot), frac: text.slice(dot) };
}

export default function Num({
  value,
  digits = 2,
  suffix = "",
  showSign = false,
  className = "",
}: {
  value: number;
  digits?: number;
  suffix?: string;
  /** Force a leading + on non-negative values (gains, changes). */
  showSign?: boolean;
  className?: string;
}) {
  const { whole, frac } = splitFigure(value, digits);
  const sign = value < 0 ? "-" : showSign ? "+" : "";

  return (
    <span className={`tabular-nums ${className}`}>
      <span className="font-bold">
        {sign}
        {whole}
      </span>
      {/* Only the decimals step down; the unit keeps the whole number's size. */}
      <span className="text-[0.82em] font-medium">{frac}</span>
      {/* Non-breaking space so the unit never wraps away from its figure. */}
      {suffix && <span className="font-medium">{` ${suffix}`}</span>}
    </span>
  );
}

/** Percentage carrying its own +/- sign and the positive/negative colour. */
export function Pct({
  value,
  digits = 2,
  /** Pass "" where the column header or context already says "percent". */
  suffix = "%",
  className = "",
}: {
  value: number | null;
  digits?: number;
  suffix?: string;
  className?: string;
}) {
  if (value === null || Number.isNaN(value)) {
    return <span className={`text-app-muted ${className}`}>—</span>;
  }
  const tone = value >= 0 ? "text-app-positive" : "text-app-negative";
  return (
    <span className={tone}>
      <Num value={value} digits={digits} suffix={suffix} showSign className={className} />
    </span>
  );
}

/**
 * A move in tögrög carrying its own sign and the positive/negative colour —
 * {@link Pct}'s twin, for where the amount says more than the percentage.
 * Nothing at all where the move is unknown: it sits beside a figure that
 * already says "—" for that.
 */
export function Delta({
  value,
  digits = 2,
  suffix = "₮",
  className = "",
}: {
  value: number | null;
  digits?: number;
  suffix?: string;
  className?: string;
}) {
  if (value === null || Number.isNaN(value)) return null;
  const tone = value >= 0 ? "text-app-positive" : "text-app-negative";
  return (
    <span className={tone}>
      <Num value={value} digits={digits} suffix={suffix} showSign className={className} />
    </span>
  );
}
