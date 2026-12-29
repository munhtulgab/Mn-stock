import Link from "next/link";
import { after } from "next/server";
import { getDb } from "@/lib/mongodb";
import { getCurrentUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import {
  byNewest,
  countNewSince,
  getMarketNews,
  markNewsSeen,
  WINDOW_DAYS,
  type MarketNewsItem,
} from "@/lib/marketNews";
import NewsRefresher from "@/components/NewsRefresher";
import NewsList from "@/components/NewsList";
import MarketReviewCard from "@/components/MarketReviewCard";
import TradeReportCard from "@/components/TradeReportCard";
import ReviewTabs, { type ReviewTab } from "@/components/ReviewTabs";
import ReportSlider from "@/components/ReportSlider";
import { getMarketReviews, weeklyReviewTitle } from "@/lib/marketReview";
import { getTradeReports, type TradeReport } from "@/lib/tradeReports";
import type { MarketReview } from "@/lib/marketReview";
import { dayHeading } from "@/lib/day";

export const dynamic = "force-dynamic";

/**
 * Fragment that opens the weekly tab, for the feed row below.
 *
 * ASCII, though everything around it is Cyrillic: a fragment goes into the
 * address bar percent-encoded, so `location.hash` reads back as
 * "%D0%B4%D0%BE..." and never matches the tab it was written from.
 */
const WEEKLY_HASH = "weekly-review";

/**
 * The app's weekly summary, as a story in the feed.
 *
 * It is a report of the same kind as the exchange's own — five named days,
 * the same turnover, the same movers — and a reader scanning the week's
 * headlines should find it among them rather than only as a panel above
 * them. It links into the page it is already on, which is why NewsList
 * leaves an internal row in the current tab.
 */
function weeklyReviewStory(review: MarketReview): MarketNewsItem {
  return {
    title: weeklyReviewTitle(review),
    url: `#${WEEKLY_HASH}`,
    source: "MSE Advisor",
    // Dated to the close of the week's last session, so it files under that
    // day and sorts among the day's headlines by when it describes rather
    // than jumping to the top of them for want of a time. The exchange shuts
    // at one; a review of the week is written once it has.
    date: `${review.to}T13:00`,
  };
}

function groupByDay(items: MarketNewsItem[]): [string, MarketNewsItem[]][] {
  const groups = new Map<string, MarketNewsItem[]>();
  for (const item of items) {
    const day = item.date.slice(0, 10);
    groups.set(day, [...(groups.get(day) ?? []), item]);
  }
  // Days newest first, and each day's stories newest first within it — by
  // the feed's own comparator, so what a reader sees and what decides the
  // order are the same thing. This used to have a comparator of its own that
  // fell back to `addedAt` as the feed stores it, an ISO instant in UTC,
  // and compared it against stamps stated in Ulaanbaatar time. Eight hours
  // adrift, that put every row without a stated hour — which is what every
  // Facebook post was — below the day's stated-time stories regardless of
  // when it had actually appeared, while the row printed the local time and
  // showed the contradiction.
  return [...groups.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, dayItems]) => [day, [...dayItems].sort(byNewest)]);
}

/**
 * One period's tab: the figures worked out from stored closes, and beside
 * them what the exchange itself published about the same period — which is
 * often more than one article, so that side is a slider.
 */
function reviewTab(
  label: string,
  title: string,
  review: MarketReview | null,
  reports: TradeReport[],
  options: { hash?: string } = {},
): ReviewTab {
  // A period with nothing to show keeps its chip and says so. It used to
  // vanish, which told a reader looking for last week that there was no such
  // thing rather than that its prices had not arrived.
  if (!review && reports.length === 0) {
    return {
      label,
      hash: options.hash,
      content: (
        <section className="rounded-2xl border border-dashed border-app-border p-4 space-y-1">
          <h2 className="text-sm font-semibold text-app-text">{title}</h2>
          <p className="text-xs text-app-muted">
            Энэ хугацааны хаалтын ханш биржээс ирээгүй тул тойм бодогдоогүй байна.
          </p>
        </section>
      ),
    };
  }

  return {
    label,
    hash: options.hash,
    content: (
      // Side by side only when there are two of them: the month has nothing
      // of the exchange's own, and one card in a two-column grid is a card
      // beside a hole. Stretched rather than top-aligned, so the two end
      // level instead of one trailing off below the other.
      <div
        className={`space-y-4 lg:space-y-0 lg:grid lg:gap-4 lg:items-stretch ${
          review && reports.length > 0 ? "lg:grid-cols-2" : "lg:grid-cols-1"
        }`}
      >
        {review && <MarketReviewCard title={title} review={review} />}
        {reports.length > 0 && (
          <ReportSlider
            labels={reports.map((report) => report.title)}
            slides={reports.map((report) => (
              // Keyed by url: only the exchange's own articles have an id,
              // and a slide from anywhere else would key on undefined.
              <TradeReportCard key={report.url} report={report} />
            ))}
          />
        )}
        {!review && (
          <p className="px-1 text-xs text-app-muted">
            Энэ хугацааны хаалтын ханш биржээс ирээгүй тул өсөлт, бууралтын тойм
            бодогдоогүй. Биржийн өөрийн тоймыг харуулж байна.
          </p>
        )}
      </div>
    ),
  };
}

export default async function NewsPage() {
  const db = await getDb();
  const [user, { items, today, yesterday, stale, facebook }] = await Promise.all([
    getCurrentUser(db),
    getMarketNews(db),
  ]);
  const admin = await isAdmin(db, user);
  // The reports come out of the feed — they are headlines already in it.
  //
  // The weekly review is no longer anchored to the exchange's article. It
  // used to be, so the two covered the same five days while they sat side by
  // side; but the exchange publishes its review of a week during the week
  // after, which left the card describing the previous week on the Friday of
  // a full one. They are slides in one slot now, each carrying its own dates,
  // and the app's summary describes the week it has the prices for.
  // The reviews first: the day's card decides which session the tab is about,
  // and the reports beside it are chosen to match rather than the other way
  // round. The exchange publishes a session's report a couple of hours after
  // it closes, so by the evening its newest is today's while the card is
  // still about the session before.
  const reviews = await getMarketReviews(db);
  const reports = await getTradeReports(db, items, { session: reviews.day?.to });
  // Placed by its own timestamp among the day's headlines, like every other
  // row: groupByDay sorts each day newest first.
  const feed = reviews.week
    ? [weeklyReviewStory(reviews.week), ...items]
    : items;
  const days = groupByDay(feed);
  const fresh = countNewSince(items, user?.newsSeenAt);

  // Marked after the page has been sent, so what the reader is looking at is
  // still counted as new — the next visit is what resets it.
  if (user?._id) {
    const id = user._id;
    after(() =>
      markNewsSeen(db, id).catch((err) =>
        console.error("marking the news feed seen failed", err),
      ),
    );
  }

  // The last session leads, because it is the one that has just changed.
  // The chips name the period rather than the date — "Сүүлийн өдөр" is the
  // same chip every day, where "Өчигдөр" became "Өнөөдөр" and moved under
  // the reader; the dated heading inside each panel says which day it is.
  const tabs = [
    // Named for the period, not the date. The card covers the last session
    // that has closed, which is yesterday's on most days and Friday's on a
    // Monday — "Өчигдрийн" would be wrong on the second of those, and the
    // dated line inside the card says which day it is either way.
    reviewTab(
      "Сүүлийн өдөр",
      "Сүүлийн өдрийн зах зээлийн тойм",
      reviews.day,
      reports.daily,
    ),
    // Named for the five days it covers, and sliding: the app's summary and
    // the exchange's own review of the same week are two accounts of one
    // thing and share a slot.
    // Laid out like the day's: the summary, and the exchange's own review of
    // the same week beside it on a wide screen and under it on a phone.
    //
    // It was a single slider for a while, the two as slides in one slot. That
    // read well on paper and badly in the hand — the exchange's article was
    // behind a swipe nobody knew was there, so the week looked as though it
    // had no report at all while the day plainly did.
    reviewTab(
      "Өнгөрсөн долоо хоног",
      "Долоо хоногийн тойм",
      reviews.week,
      reports.weekly,
      { hash: WEEKLY_HASH },
    ),
    reviewTab("Сүүлийн сар", "Өнгөрсөн сарын зах зээлийн тойм", reviews.month, []),
  ];

  return (
    <div className="px-4 pt-6 pb-4 space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-app-text">Зах зээлийн мэдээ</h1>
          <p className="text-xs text-app-muted mt-0.5">
            Сүүлийн {WINDOW_DAYS} хоног
            {fresh > 0 && ` · ${fresh} шинэ мэдээ`}
          </p>
        </div>
        <NewsRefresher stale={stale} empty={items.length === 0} />
      </div>

      {/* The reviews lead: what the session, the week and the month did is
          the thing a reader wants before the day's headlines. */}
      <ReviewTabs tabs={tabs} />

      {/* To whoever can do something about it. A reader sees a feed without
          Facebook in it either way, and cannot renew the key. */}
      {admin && facebook?.fault && (
        <div className="rounded-2xl border border-app-border bg-app-card p-4 text-xs text-app-muted space-y-1">
          <p className="text-sm font-semibold text-app-text">Facebook мэдээ татагдахгүй байна</p>
          <p>
            {facebook.fault}
            {facebook.newest && ` Хамгийн сүүлийн пост ${facebook.newest.slice(0, 10)}-ных.`}
          </p>
          <Link href="/admin/settings" className="inline-block text-brand font-semibold">
            Түлхүүр шинэчлэх
          </Link>
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-app-border p-6 text-center text-sm text-app-muted space-y-2">
          <p>{stale ? "Мэдээ бэлдэж байна." : `Сүүлийн ${WINDOW_DAYS} хоногт мэдээ олдсонгүй.`}</p>
          {/* The sources are the installation's, set under Удирдлага → Систем.
              This pointed at the reader's own settings page after the sources
              had left it, and that page is the statement import now. Shown to
              the people who can add one; anyone else would be turned away. */}
          {admin && (
            <Link href="/admin/settings" className="text-brand font-semibold">
              Мэдээллийн сайт нэмэх
            </Link>
          )}
        </div>
      ) : (
        // One column at every width: two columns put a Monday beside a
        // Thursday, and a feed that is read newest-first should be read
        // straight down.
        <div className="space-y-5">
        {days.map(([day, dayItems]) => (
          <section key={day}>
            <h2 className="text-xs font-semibold text-app-muted mb-2">
              {dayHeading(day, today, yesterday)}
            </h2>
            <NewsList items={dayItems} />
          </section>
        ))}
        </div>
      )}
    </div>
  );
}
