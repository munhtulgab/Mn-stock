import Link from "next/link";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { getDb } from "@/lib/mongodb";
import {
  applyLiveQuotes,
  getDashboardRows,
  refreshDashboardSnapshotIfIdle,
  tradedThisMonth,
} from "@/lib/data";
import { getCurrentUser } from "@/lib/auth";
import { getPortfolioSummary, getWatchlist } from "@/lib/portfolio";
import { endingWith, getDailyGains } from "@/lib/dailyGains";
import { bullShare } from "@/lib/gainBars";
import { getMarketIndices, refreshMarketIndicesIfStale } from "@/lib/indices";
import { fetchMarketOpen } from "@/lib/marketinfo/quotes";
import { checkSignalChangesIfDue } from "@/lib/signalHistory";
import { getMarketNews, refreshMarketNews } from "@/lib/marketNews";
import { boardFrom } from "@/lib/marketBoard";
import { getSettings } from "@/lib/settings";
import StockAvatar from "@/components/StockAvatar";
import Section from "@/components/Section";
import WatchlistPane from "@/components/WatchlistPane";
import SignalBadge from "@/components/SignalBadge";
import Sparkline from "@/components/Sparkline";
import Num, { Pct } from "@/components/Num";
import { IndexCards, Movers } from "@/components/MarketBoard";
import PortfolioValueCard from "@/components/PortfolioValueCard";
import PageHeader from "@/components/PageHeader";

export const dynamic = "force-dynamic";

/** How many of them there are, and the reason the box is the height it is. */
const TOP_PICKS = 5;

export default async function HomePage() {
  const db = await getDb();
  const user = await getCurrentUser(db);
  // The layout sends a signed-out reader to the login page, but it renders
  // alongside this and not before it: without its own check this one went on
  // to read the portfolio of nobody, and threw on every signed-out visit.
  if (!user) redirect("/login");
  const settings = await getSettings(db);
  const [snapshot, portfolio, watchlist, indices, marketOpen] = await Promise.all([
    getDashboardRows(db),
    getPortfolioSummary(db, user._id!),
    getWatchlist(db, user._id!),
    getMarketIndices(db),
    // Alongside the rest rather than after it: it is one short request behind
    // its own cache, and the page should not wait a second time for it.
    fetchMarketOpen().catch(() => null),
  ]);
  const [live, month] = await Promise.all([
    applyLiveQuotes(snapshot.rows, { extraCaCerts: settings.extraCaCerts }),
    // The picture behind the figure, never the figure: a page that could not
    // work out the month still says what the portfolio is worth.
    getDailyGains(db, user._id!, portfolio.holdings).catch(() => []),
  ]);
  const { rows, session } = live;
  // What the page is sent with. It keeps itself current from there on.
  const board = boardFrom(live, indices, marketOpen);

  // Both after the page has been sent. Signals turn during a session, not at
  // the hour the nightly cron happens to run, and news is published all day;
  // waiting for either would have meant hearing about it a day late, or only
  // if somebody happened to open the news tab. Each is gated — the signal
  // check to once a quarter of an hour, the news to its own half-hour cache
  // — so a busy morning does not run them over and over.
  after(async () => {
    // First, because everything below reads the rows it produces — and
    // because a reader who arrived on a stale snapshot is the reason it is
    // being rebuilt at all. It used to be rebuilt in front of them: four
    // hundred companies' worth of indicators before the page painted.
    if (snapshot.stale) await refreshDashboardSnapshotIfIdle(db);
    await checkSignalChangesIfDue(db);
    await refreshMarketIndicesIfStale(db);
    const { stale } = await getMarketNews(db);
    if (stale) await refreshMarketNews(db);
  });

  const displayName = user.fullName || user.username || "";

  // Untraded listings score 0 across the board; ranking them as "top picks"
  // would just surface whatever sorts first alphabetically. A listing that has
  // not traded this month is excluded for the same reason its indicators are
  // meaningless — and because a pick nobody can act on is not one.
  const topPicks = tradedThisMonth(rows, session)
    .filter(
      // A company with no verdict cannot be a pick: there is nothing to rank
      // it by and nothing to badge it with.
      (r): r is typeof r & { score: number; signal: NonNullable<typeof r.signal> } =>
        r.lastPrice !== null && r.score !== null && r.score !== 0 && r.signal !== null,
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_PICKS);

  return (
    <div className="px-4 pt-6 pb-4 space-y-6">
      <PageHeader eyebrow="Сайн байна уу," title={`${displayName} 👋`} />

      {/* One column on a phone, two from a laptop up — and the same source
          order in both, so nothing has to be read in a different sequence
          depending on the screen. Sections that carry a row of cards or a
          full-width list keep both columns; the two short lists pair up. */}
      <div className="space-y-6 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-6 lg:items-start">
      <PortfolioValueCard
        totalValue={portfolio.totalValue}
        todayGain={portfolio.todayGain}
        todayGainPct={portfolio.todayGainPct}
        share={bullShare(portfolio.todayUp, portfolio.todayDown)}
        gains={endingWith(month, session, portfolio.todayGain).map((day) => day.gain)}
      />

      <IndexCards initial={board} />

      <Section
        title="Миний хөрөнгө"
        action={{ href: "/portfolio", label: "Бүгдийг харах" }}
        fill
      >
        {portfolio.holdings.length === 0 ? (
          <Empty>Одоогоор хувьцаа худалдаж аваагүй байна.</Empty>
        ) : (
          /* Every holding, not the first four — five rows of box and the rest
             behind them, on a phone as much as on a laptop.

             Five and no part of a sixth. Measured: a row is 65px and the
             fifth ends 326px below the box's top edge, so 327 with the bottom
             border is where the box closes — exactly five, cleanly. It was
             344 before, which left the sixth cut across its middle.

             The cap used to be `lg:` only, so a phone with eleven holdings
             gave eleven rows and a card half a screen tall. The rows are the
             same 65px at every width — same padding, same type — so one
             figure serves both and the phone scrolls inside the card the way
             the wide layout already did.

             No `overflow-hidden`: `.pane-scroll` sets overflow-y and the two
             would fight over one property — a scroll container clips to its
             own border radius anyway. */
          <div className="pane-scroll overflow-x-hidden rounded-2xl border border-app-border bg-app-card divide-y divide-app-divider max-h-[20.4375rem] lg:flex-1 lg:min-h-0">
            {portfolio.holdings.map((h) => (
              <Link
                key={h.symbol}
                href={`/stock/${h.symbol}`}
                className="flex items-center gap-3 px-4 py-3 active:bg-app-elevated"
              >
                <StockAvatar symbol={h.symbol} />
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-app-text text-sm">{h.symbol}</div>
                  <div className="text-xs text-app-muted">{h.quantity} ширхэг</div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-sm text-app-text">
                    <Num value={h.marketValue} digits={2} suffix="₮" />
                  </div>
                  <div className="text-xs">
                    <Pct value={h.gainLossPct} />
                  </div>
                </div>
              </Link>
            ))}
          </div>
        )}
      </Section>

      {watchlist.length > 0 && <WatchlistPane items={watchlist} />}

      <Movers
        initial={board}
        side="gainers"
        title="Өсөлттэй"
        action={{ href: "/discover", label: "Зах зээл" }}
      />
      <Movers initial={board} side="losers" title="Бууралттай" />

      {topPicks.length > 0 && (
      <Section
        title="Онооны шилдэг"
        action={{ href: "/discover", label: "Бүгд" }}
        className="lg:col-span-2"
      >
        {/* Built like a row on the Зах зээл page, because it is one: the same
            company, ranked by the same score, and a reader who taps through
            should not have to re-read a different arrangement of the same
            figures. The verdict moves up beside the ticker where that page
            keeps it, and the price, the day's move and the trend line come
            with it — a pick with no price attached says nothing about whether
            it can be acted on.

            No trade date, unlike that page. It carries one because it lists
            the whole board, dormant listings included, where a price with no
            date on it reads as today's. Nothing dormant reaches this list —
            every row here traded in the current month or it would not have
            been ranked — so the date was a line of small print under five
            prices that are all recent, and it cost the trend line its place
            on a phone.

            So the trend line is on every row at every width now: 358px of
            phone carries an avatar, a name, a score, 56px of chart and a
            price, and every row is the same shape as the one above it. */}
        <div className="rounded-2xl border border-app-border bg-app-card divide-y divide-app-divider overflow-hidden">
          {topPicks.map((r) => (
            <Link
              key={r.symbol}
              href={`/stock/${r.symbol}`}
              className="flex items-center gap-3 px-4 py-3 active:bg-app-elevated"
            >
              <StockAvatar symbol={r.symbol} />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-app-text text-sm">{r.symbol}</span>
                  <SignalBadge signal={r.signal} size="sm" />
                </div>
                <div className="text-xs text-app-muted truncate">{r.name}</div>
              </div>
              <span className="shrink-0 w-8 text-right text-sm tabular-nums text-app-text">
                {r.score}
              </span>
              <div className="shrink-0 w-14 lg:w-32">
                <Sparkline
                  data={r.sparkline}
                  positive={(r.changePct ?? 0) >= 0}
                  width={56}
                  height={24}
                  fill
                />
              </div>
              {/* Both units, as on the same row on the Зах зээл page: a bare
                  1,585,500 over a bare +0.27 is two figures with nothing
                  saying what either measures. */}
              <div className="text-right shrink-0 lg:w-28">
                <div className="text-sm text-app-text">
                  {r.lastPrice === null ? (
                    <span className="text-app-muted">—</span>
                  ) : (
                    <Num value={r.lastPrice} digits={2} suffix="₮" />
                  )}
                </div>
                <div className="text-xs">
                  <Pct value={r.changePct} />
                </div>
              </div>
            </Link>
          ))}
        </div>
      </Section>
      )}
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-app-border p-5 text-center text-sm text-app-muted">
      {children}
    </div>
  );
}
