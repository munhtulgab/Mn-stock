import type { Db } from "mongodb";
import { getDashboardRows } from "@/lib/data";
import { getSettings } from "@/lib/settings";
import { sendSms } from "@/lib/callpro";
import type { Signal } from "@/lib/types";
import { notifyFollowersOfSignals } from "@/lib/personalAlerts";

/**
 * Which engine produced a stored signal.
 *
 * 1 was the six-indicator rule engine. 2 is the combined analysis — the
 * scorecard, the ratios against the sector and the risk figures — which is
 * what a company's own page has always shown and what the whole app reads
 * now. 3 ranks the risk part against the market instead of fixed lines,
 * which moves scores across the board without anything having traded.
 *
 * Bump this whenever a change would move verdicts across the market. A
 * signal is only comparable with one from the same engine: measured against
 * the other, most of the market appears to move at once, and the reader is
 * handed a hundred alerts about companies that did nothing. Stored signals
 * from an older engine are re-baselined silently below instead.
 */
const SIGNAL_ENGINE_VERSION = 3;

interface SignalHistoryDoc {
  companyCode: number;
  symbol: string;
  signal: Signal;
  updatedAt: Date;
  /** Absent on documents written before engines were numbered, i.e. engine 1. */
  engine?: number;
}

export interface SignalChange {
  symbol: string;
  name: string;
  from: Signal | "NEW";
  to: Signal;
}

/**
 * Compares freshly computed recommendations against the last-known signal
 * per company. On the very first run (no history yet) it just seeds the
 * baseline silently — otherwise every company would show up as "changed".
 * Any real BUY/SELL/HOLD transitions found after that are pushed to all
 * subscribed devices as a single summary notification.
 */
/**
 * Sends the same summary over SMS, but only when the operator has switched it
 * on and configured CallPro. Failures are swallowed per recipient so one bad
 * number cannot stop the rest of the alert run.
 */
async function sendSignalSms(db: Db, body: string): Promise<number> {
  const { sms } = await getSettings(db);
  if (!sms.enabled || !sms.apiKey || !sms.from || sms.recipients.length === 0) {
    return 0;
  }

  const creds = { apiKey: sms.apiKey, from: sms.from, brand: sms.brand };
  const results = await Promise.all(
    sms.recipients.map(async (to) => {
      const result = await sendSms(creds, to, body);
      if (!result.ok) console.error(`sms to ${to} failed: ${result.error}`);
      return result.ok;
    }),
  );
  return results.filter(Boolean).length;
}

export async function checkSignalChangesAndNotify(db: Db): Promise<{
  changes: SignalChange[];
  notified: boolean;
  smsSent: number;
  /** Delivery failures, so a silent run says why it was silent. */
  pushErrors?: string[];
}> {
  const { rows } = await getDashboardRows(db);
  // A row with no verdict is not a company whose verdict has changed. These
  // used to carry the older rule engine's answer instead of nothing, so a
  // run where the combined analysis failed announced its opinion of the whole
  // market — forty-six alerts, none of them matching the pages they linked
  // to. Nothing to compare is nothing to announce.
  const priced = rows.filter(
    (r): r is typeof r & { signal: NonNullable<typeof r.signal> } =>
      r.lastPrice !== null && r.signal !== null,
  );

  const historyCollection = db.collection<SignalHistoryDoc>("signalHistory");
  const existing = await historyCollection.find({}).toArray();
  const isFirstRun = existing.length === 0;
  // Only signals from the current engine are something this run can be
  // compared against. A company still carrying an older engine's verdict has
  // no comparable previous state, so it falls through as NEW — recorded,
  // announced to nobody, and comparable from the next run onwards.
  const previousByCode = new Map(
    existing
      .filter((h) => (h.engine ?? 1) === SIGNAL_ENGINE_VERSION)
      .map((h) => [h.companyCode, h.signal]),
  );

  const changes: SignalChange[] = [];
  const ops = priced.map((row) => {
    const previous = previousByCode.get(row.companyCode);
    if (!isFirstRun && previous !== row.signal) {
      changes.push({
        symbol: row.symbol,
        name: row.name,
        from: previous ?? "NEW",
        to: row.signal,
      });
    }
    return {
      updateOne: {
        filter: { companyCode: row.companyCode },
        update: {
          $set: {
            companyCode: row.companyCode,
            symbol: row.symbol,
            signal: row.signal,
            updatedAt: new Date(),
            engine: SIGNAL_ENGINE_VERSION,
          },
        },
        upsert: true,
      },
    };
  });

  if (ops.length > 0) {
    await historyCollection.bulkWrite(ops, { ordered: false });
  }

  // A first classification is not a change. The sync prices a few companies
  // per run and takes days to work through four hundred listings, so every
  // one of them reaches this point as NEW at some point — and announcing
  // those would hand the reader four hundred alerts saying the app had
  // finished thinking about a company for the first time. They are kept in
  // the history above, which is what makes the *next* move announceable.
  const moved = changes.filter((c) => c.from !== "NEW");

  if (isFirstRun || moved.length === 0) {
    return { changes, notified: false, smsSent: 0 };
  }

  // Nobody is told about a company they neither hold nor watch. Each holder
  // and watcher gets a row in their own feed for every move in their own
  // companies; the operator's filter decides which of those also interrupt
  // them with a push — and, separately, which reach the SMS recipients.
  const { notifications } = await getSettings(db);
  const codeOf = new Map(priced.map((r) => [r.symbol, r.companyCode]));
  const personal = await notifyFollowersOfSignals(
    db,
    moved.flatMap((c) => {
      const companyCode = codeOf.get(c.symbol);
      return companyCode === undefined
        ? []
        : [{ companyCode, symbol: c.symbol, name: c.name, from: c.from as Signal, to: c.to }];
    }),
    notifications.signals,
  ).catch((err) => {
    console.error("personal signal alerts failed", err);
    return { readers: 0, pushed: 0 };
  });

  // The operator's own SMS line: fixed recipients who asked for the whole
  // market's changes. Not a reader's notification, and unchanged.
  const alerting = moved.filter((c) => notifications.signals.includes(c.to));
  let smsSent = 0;
  if (alerting.length > 0) {
    const preview = alerting
      .slice(0, 5)
      .map((c) => `${c.symbol} ${c.from}→${c.to}`)
      .join(", ");
    const body =
      alerting.length > 5 ? `${preview} +${alerting.length - 5} бусад` : preview;
    smsSent = await sendSignalSms(
      db,
      `MSE: ${alerting.length} дохио шинэчлэгдлээ. ${body}`,
    ).catch((err) => {
      console.error("signal sms failed", err);
      return 0;
    });
  }

  return { changes, notified: personal.pushed > 0, smsSent };
}

/**
 * Forgets what these companies' signals were, so the next check records them
 * without announcing anything.
 *
 * For when weeks of missing sessions are put into a history at once. The
 * verdict that comes of it is new to this app and not to the market.
 */
export async function rebaselineSignals(db: Db, companyCodes: number[]): Promise<void> {
  if (companyCodes.length === 0) return;
  await db
    .collection<SignalHistoryDoc>("signalHistory")
    .updateMany({ companyCode: { $in: companyCodes } }, { $set: { engine: 0 } });
}

/** How often the market is re-checked for signal changes. */
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

interface SignalCheckMarker {
  key: string;
  checkedAt: Date;
}

/**
 * Runs the check unless it has just run.
 *
 * The daily sync used to be the only caller, which meant a signal that
 * turned during a session was reported the next time the cron fired — up to
 * a day later, and long after the badge on screen had already changed. The
 * home page asks for this after it has answered, so the market is re-checked
 * whenever somebody is looking, and the marker keeps that to once a quarter
 * of an hour however many people are.
 */
export async function checkSignalChangesIfDue(db: Db): Promise<boolean> {
  const marker = db.collection<SignalCheckMarker>("signalCheckMarker");
  // Claimed with the same condition that reads it, so two requests arriving
  // together cannot both decide it is their turn.
  const claimed = await marker.updateOne(
    {
      key: "main",
      $or: [
        { checkedAt: { $lt: new Date(Date.now() - CHECK_INTERVAL_MS) } },
        { checkedAt: { $exists: false } },
      ],
    },
    { $set: { key: "main", checkedAt: new Date() } },
    { upsert: false },
  );
  if (claimed.matchedCount === 0) {
    // Either it ran recently, or there is no marker yet to claim.
    const created = await marker
      .updateOne(
        { key: "main" },
        { $setOnInsert: { key: "main", checkedAt: new Date() } },
        { upsert: true },
      )
      .catch(() => null);
    if (!created?.upsertedCount) return false;
  }

  try {
    await checkSignalChangesAndNotify(db);
    return true;
  } catch (err) {
    console.error("scheduled signal check failed", err);
    return false;
  }
}
