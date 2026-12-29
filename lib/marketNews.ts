import type { Db } from "mongodb";
import { getSettings } from "@/lib/settings";
import {
  fetchArticleDates,
  fetchNewsSources,
  type NewsHeadline,
  type NewsSourceResult,
} from "@/lib/mse/newsSources";
import { facebookState, type FacebookSpend, type FacebookState } from "@/lib/mse/facebook";
import {
  fetchExchangeNews,
  fetchExchangeNewsSince,
  type ExchangeNewsItem,
} from "@/lib/mse/exchangeNews";
import { getTradeReports } from "@/lib/tradeReports";
import {
  shiftDays,
  todayAndYesterday,
  ulaanbaatarDaysAgo,
  ulaanbaatarTime,
} from "@/lib/day";
import { recordNotifications } from "@/lib/notifications";
import { sendPushToAll } from "@/lib/push";
import type { Security, User } from "@/lib/types";

/**
 * The market's news, rather than one company's.
 *
 * The company view asks "which of these name APU"; this one asks whether a
 * story is about the market at all. The publishers here are business titles
 * but not only that — the same front page carries a concert announcement and
 * a piece on tigers — so an item has to name a listed company or use the
 * vocabulary of trading to qualify.
 *
 * Items without a stated date are dropped: a thirty-day window cannot
 * honestly include something that might be from 2019.
 */

export interface MarketNewsItem {
  title: string;
  url: string;
  source: string;
  /** Local `YYYY-MM-DD[THH:MM:SS]`. */
  date: string;
  /**
   * When the feed first carried this story, as an ISO instant.
   *
   * Not the same thing as `date`: a publisher's date is the day it says the
   * story is from, which for a site that backfills can be a week before we
   * ever saw it. What counts as new to a reader is when it turned up here.
   */
  addedAt?: string;
}

export const WINDOW_DAYS = 30;

/**
 * What makes a story market news. Compounds rather than stems: "ашиг" alone
 * also matches "ашигт малтмал", and "санхүү" pulls in children's financial
 * literacy — measured against a live month of five sources.
 */
const MARKET_TERMS = [
  "хувьцаа",
  "арилжаа",
  "бирж",
  "МХБ",
  "индекс",
  "ТОП-20",
  "ногдол ашиг",
  "дивиденд",
  "IPO",
  "бонд",
  "ханш",
  "зах зээл",
  "ХК",
  "ХХК",
  "ББСБ",
  "Монголбанк",
  "хөрөнгө оруул",
  "хөрөнгийн зах",
  "үнэт цаас",
  "брокер",
  "капитал",
  "цэвэр ашиг",
  "ашигт ажиллагаа",
  "борлуулалтын орлого",
  "санхүүгийн тайлан",
  "санхүүгийн гүйцэтгэл",
  "санхүүгийн үзүүлэлт",
  "хувьцаат",
  "эзэмшигч",
  "бодлогын хүү",
  "инфляц",
  "зээлийн",
];

/**
 * Anchored at the front only. Mongolian glues its suffixes on — "арилжаа"
 * becomes "арилжааны" — so the end cannot be pinned, but the start still
 * keeps a term from matching inside an unrelated word.
 */
const MARKET_PATTERNS = MARKET_TERMS.map(
  (term) => new RegExp(`(?<![\\p{L}\\p{N}])${term}`, "iu"),
);

function isMarketRelated(text: string, symbols: Set<string>): boolean {
  if (MARKET_PATTERNS.some((p) => p.test(text))) return true;
  // A ticker on its own is enough: "SBM H1 | ..." names no other keyword.
  return (text.match(/\b[A-Z]{2,5}\b/g) ?? []).some((t) => symbols.has(t));
}

export interface MarketNews {
  items: MarketNewsItem[];
  /** Ulaanbaatar's today and yesterday, for "Өнөөдөр"/"Өчигдөр" headings. */
  today: string;
  yesterday: string;
  /**
   * True when the stored feed is old enough to be worth rebuilding. The page
   * shows what it has and refreshes behind it — building the feed means
   * fetching every configured site, which is far too long to hold a tab.
   */
  stale: boolean;
  /** Why no Facebook post can arrive, and since when; absent while they can. */
  facebook?: FacebookState;
}

/**
 * A ceiling, not the length of the feed: that is the thirty-day window's job.
 *
 * It was eighty, which a dozen sources fill in eight sessions — so a page
 * headed "Сүүлийн 30 хоног" stopped at the week before last, and the rest of
 * the month was fetched, filtered and thrown away on every run.
 */
const MAX_ITEMS = 400;

const CACHE_KEY = "market";
const CACHE_MS = 30 * 60 * 1000;

/** Bump when the stored shape changes so old rows are rebuilt, not served. */
const SCHEMA_VERSION = 5;

interface MarketNewsSnapshot {
  key: string;
  schemaVersion?: number;
  items: MarketNewsItem[];
  computedAt: Date;
  /**
   * Stories the announcer has already dealt with, newest first.
   *
   * Kept apart from `items` because the two answer different questions.
   * `items` is the page, and it is capped and windowed: a story falls off it
   * when enough newer ones exist, and a story that falls off and later comes
   * back looks, to anything comparing against `items` alone, like a story
   * nobody has ever seen. This list is the announcer's own memory, and it
   * outlives the page by several times over.
   */
  announced?: string[];
  facebook?: FacebookState;
}

function withinWindow(date: string, from: string): boolean {
  return date.slice(0, 10) >= from;
}

/** The exchange's own newsroom: a source, but not one that is configured. */
const EXCHANGE_SOURCE = "mse.mn";

/** `https://www.example.mn/news` → `example.mn`, or the string as given. */
function hostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * How many undated stories a run will open to find out when they happened.
 *
 * A ceiling rather than a setting. Only stories that already read as market
 * news get opened, and on a normal day a publisher files a handful of those;
 * the cap is what stops a site that suddenly dates nothing from turning one
 * sync into two hundred requests.
 */
const DATES_TO_FETCH = 24;

async function collect(
  results: { url: string; status: string; headlines: NewsHeadline[] }[],
  from: string,
  symbols: Set<string>,
  extraCaCerts?: string,
): Promise<MarketNewsItem[]> {
  const seen = new Set<string>();
  const candidates: { headline: NewsHeadline; source: string }[] = [];

  // Relevance before dates, which is the other way round from how this ran.
  // The date test used to come first and threw away every story a scraped
  // listing had not dated — which was every story from every HTML source on
  // the installation. Judging relevance first leaves a short list worth
  // opening to ask when it was published.
  for (const result of results) {
    if (result.status !== "ok") continue;
    const source = hostname(result.url);

    for (const headline of result.headlines) {
      if (headline.date && !withinWindow(headline.date, from)) continue;
      if (!isMarketRelated(`${headline.title} ${headline.summary ?? ""}`, symbols)) {
        continue;
      }
      candidates.push({ headline, source });
    }
  }

  const undated = candidates.filter((c) => !c.headline.date).map((c) => c.headline.url);
  const fetched =
    undated.length > 0
      ? await fetchArticleDates(undated, { extraCaCerts, limit: DATES_TO_FETCH }).catch(
          (err) => {
            console.error("article date fetch failed", err);
            return new Map<string, string>();
          },
        )
      : new Map<string, string>();

  const items: MarketNewsItem[] = [];
  for (const { headline, source } of candidates) {
    const date = headline.date ?? fetched.get(headline.url);
    // Still undated: a thirty-day window cannot honestly include something
    // that might be from 2019.
    if (!date || !withinWindow(date, from)) continue;
    // The same story syndicated twice is one story.
    const key = storyKey({ ...headline, source, date });
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ title: headline.title, url: headline.url, source, date });
  }

  return items.sort(byNewest).slice(0, MAX_ITEMS);
}

/**
 * When a story counts as having appeared, for ordering.
 *
 * Its own stamp where it has one, and otherwise the moment the feed first
 * carried it — read in Ulaanbaatar time, because that is the clock every
 * stated stamp here is on and the one the row itself prints. `addedAt` is an
 * ISO instant in UTC, and comparing its digits against a local stamp is a
 * comparison eight hours out: a Facebook post the feed met at 09:55Z sorted
 * as though it were 09:55 in Ulaanbaatar, below a 16:24 exchange notice,
 * while the row beside it read 17:55.
 *
 * So a row with no stated hour still falls in a sensible place among the
 * rows that have one, instead of sinking to the foot of its day.
 */
function moment(item: MarketNewsItem): string {
  if (item.date.length > 10) return item.date;
  if (!item.addedAt) return item.date;
  const seen = new Date(item.addedAt);
  return Number.isNaN(seen.getTime())
    ? item.date
    : `${item.date.slice(0, 10)}T${ulaanbaatarTime(seen)}`;
}

/**
 * Newest first, by the moment each story carries.
 *
 * Exported because the page sorts each day's rows again after folding its
 * own summaries in, and it used to do that with a second comparator of its
 * own — one that took `addedAt` raw. Two orderings of one feed is one too
 * many, and the one that was visible was the wrong one.
 */
export function byNewest(a: MarketNewsItem, b: MarketNewsItem): number {
  return moment(b).localeCompare(moment(a));
}

/**
 * Reads the stored feed. Deliberately does no fetching: tapping the tab used
 * to wait on every configured site at once, which is what made the bar feel
 * stuck. {@link refreshMarketNews} does the work, from the background.
 */
export async function getMarketNews(db: Db): Promise<MarketNews> {
  // Resolved here rather than in the page: the window is defined by "now",
  // and a component that reads the clock while rendering is not idempotent.
  const days = todayAndYesterday();

  const cached = await db
    .collection<MarketNewsSnapshot>("marketNewsSnapshots")
    .findOne({ key: CACHE_KEY });

  const current =
    cached?.schemaVersion === SCHEMA_VERSION &&
    Date.now() - cached.computedAt.getTime() < CACHE_MS;

  return {
    items: cached?.schemaVersion === SCHEMA_VERSION ? cached.items : [],
    stale: !current,
    facebook: cached?.facebook,
    ...days,
  };
}

export interface RefreshResult {
  /** Stories the feed now holds. */
  total: number;
  /**
   * Of those, ones this run met for the first time — never fetched before and
   * never announced before, which is not the same as "not on the page a moment
   * ago": the page is capped, and stories move off it and back.
   */
  added: number;
}

/**
 * Rebuilds the feed: the exchange's own newsroom plus every configured site.
 * Slow by nature, so it runs from the refresh endpoint and the daily sync
 * rather than from a page render.
 *
 * Reports what arrived as well as what is held. "80 мэдээ" is the cap on how
 * many the feed kept, the same number every run once the window was full,
 * and telling a reader who asked for a refresh that there are eighty stories
 * answers a question they did not ask.
 */
export async function refreshMarketNews(
  db: Db,
  /** What the Facebook sources may cost this run. See {@link FacebookSpend}. */
  options: { facebook?: FacebookSpend } = {},
): Promise<RefreshResult> {
  const cutoff = ulaanbaatarDaysAgo(WINDOW_DAYS);

  const cached = await db
    .collection<MarketNewsSnapshot>("marketNewsSnapshots")
    .findOne({ key: CACHE_KEY });

  const settings = await getSettings(db);
  const listed = await db
    .collection<Security>("securities")
    .find({}, { projection: { _id: 0, symbol: 1 } })
    .toArray();
  const symbols = new Set(listed.map((s) => s.symbol));

  // The exchange is a source in its own right and needs no configuring: it
  // publishes the daily trading report, listing decisions and dividend
  // notices, which is the core of what a market-news page is for.
  const [exchange, results] = await Promise.all([
    exchangeStories(cached?.items ?? [], cutoff).catch((err) => {
      console.error("exchange news fetch failed", err);
      return [];
    }),
    settings.newsSources.length > 0
      ? fetchNewsSources(settings.newsSources, {
          apifyToken: settings.apifyToken,
          facebookToken: settings.facebookToken,
          facebookCookie: settings.facebookCookie,
          db,
          extraCaCerts: settings.extraCaCerts,
          facebook: options.facebook,
        }).catch((err) => {
          console.error("news sources fetch failed", err);
          return [];
        })
      : Promise.resolve([]),
  ]);

  const facebook = await reportSources(db, results, settings.apifyToken);

  const exchangeItems = exchange
    // Exchange notices skip the relevance test — everything the exchange
    // publishes is market news by definition.
    .filter((n) => n.date >= cutoff)
    .map((n) => ({
      title: n.title,
      url: n.url,
      source: EXCHANGE_SOURCE,
      date: n.date,
    }));

  const fetched = [
    ...withKnownTimes(exchangeItems, cached),
    ...(await collect(results, cutoff, symbols, settings.extraCaCerts)),
  ];

  // Merged with what is already stored rather than replacing it, on every run
  // and not only the ones that skipped Facebook.
  //
  // A run only ever sees the sources that answered it. Replacing the feed with
  // that made every timeout a deletion: one slow site during a rebuild and its
  // stories left the page, then came back on the next run looking new — which
  // is how a fortnight-old headline ended up being announced as it happened.
  // A story that was fetched wins over the stored copy of itself, one that has
  // aged out of the window is dropped here as it would have been anyway, and
  // one from a source the operator has since removed is dropped with it.
  const kept = new Set([EXCHANGE_SOURCE, ...settings.newsSources.map(hostname)]);
  const items = dedupe([...fetched, ...(cached?.items ?? [])])
    .filter((item) => item.date >= cutoff && kept.has(item.source))
    .sort(byNewest)
    .slice(0, MAX_ITEMS);

  // A run that produced nothing is not an answer worth storing.
  if (items.length === 0) return { total: 0, added: 0 };

  const stamped = stampArrivals(cached, items);
  const unseen = newStories(cached, items);
  await announce(db, unseen);

  await db.collection<MarketNewsSnapshot>("marketNewsSnapshots").updateOne(
    { key: CACHE_KEY },
    {
      $set: {
        key: CACHE_KEY,
        items: stamped,
        ...(facebook ? { facebook } : {}),
        computedAt: new Date(),
        schemaVersion: SCHEMA_VERSION,
        // Everything this run considered, announced or not — see
        // ANNOUNCE_MAX_AGE_DAYS for why those are not the same set.
        announced: [
          ...unseen.map(storyKey),
          ...(cached?.announced ?? []),
        ].slice(0, ANNOUNCED_MEMORY),
      },
    },
    { upsert: true },
  );

  // The bodies of the exchange's reports, read here so the page finds them
  // stored. It allows itself four seconds for one it has not seen; this run
  // has no reader waiting on it.
  await getTradeReports(db, stamped, { patient: true }).catch((err) =>
    console.error("trade reports could not be read ahead", err),
  );
  return { total: items.length, added: unseen.length };
}

/** How far short of the window the exchange's stories may start. */
const REACH_SLACK_DAYS = 4;

/**
 * The exchange's stories: the latest few, or the whole window when what is
 * held does not reach back to the start of it.
 *
 * The rest of a month is a dozen pages of the newsroom, which is worth
 * walking once and not on every run.
 */
async function exchangeStories(
  held: MarketNewsItem[],
  cutoff: string,
): Promise<ExchangeNewsItem[]> {
  const reaches = held.some(
    (item) =>
      item.source === EXCHANGE_SOURCE &&
      item.date.slice(0, 10) <= shiftDays(cutoff, REACH_SLACK_DAYS),
  );
  if (!reaches) {
    try {
      return await fetchExchangeNewsSince(cutoff);
    } catch (err) {
      console.error("the exchange's older stories could not be read", err);
    }
  }
  return fetchExchangeNews(30);
}

/**
 * Keeps the hour an exchange notice was already known to have gone out at.
 *
 * The exchange states a day and no hour, on the list and on the article both,
 * so a notice without one falls back to its arrival stamp when it is
 * displayed and sorted.
 */
function withKnownTimes(
  items: MarketNewsItem[],
  previous: MarketNewsSnapshot | null,
): MarketNewsItem[] {
  const known = new Map(
    (previous?.items ?? [])
      .filter((item) => item.date.length > 10)
      .map((item) => [storyKey(item), item.date]),
  );
  return items.map((item) => {
    const before = known.get(storyKey(item));
    return before ? { ...item, date: before } : item;
  });
}

/**
 * Says in the log which sources gave nothing, and why.
 *
 * A source that fails is a source whose stories quietly stop: the feed keeps
 * what it had until it ages out, and a month later it is simply gone.
 */
async function reportSources(
  db: Db,
  results: NewsSourceResult[],
  apifyToken: string | undefined,
): Promise<FacebookState | null> {
  for (const result of results) {
    if (result.status !== "ok") {
      console.warn(`news source ${result.url}: ${result.status} — ${result.reason ?? "no reason given"}`);
    }
  }
  const pages = results.map((r) => r.url).filter((url) => /(^|\.)facebook\.com$/.test(hostname(url)));
  if (pages.length === 0 || !apifyToken) return null;
  try {
    const state = await facebookState(db, pages, apifyToken);
    if (state.fault) {
      console.warn(
        `facebook: ${state.fault} ${pages.length} pages, newest post ${state.newest ?? "none"}, ` +
          `last stored ${state.lastStored?.toISOString() ?? "never"}`,
      );
    }
    return state;
  } catch (err) {
    console.error("facebook state could not be read", err);
    return null;
  }
}

/**
 * What makes two rows the same story: the link, plus enough of the headline
 * that a site reusing one URL for a live blog is not mistaken for a repeat.
 */
function storyKey(item: MarketNewsItem): string {
  return `${item.url}|${item.title.slice(0, 80)}`;
}

/** First copy of each story wins, so a fetched row beats a carried one. */
function dedupe(items: MarketNewsItem[]): MarketNewsItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = storyKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Carries each story's arrival time across a rebuild.
 *
 * A story keeps the instant it first appeared; one that was not in the
 * previous feed is arriving now. The very first build stamps everything at
 * once, which is correct and harmless: nobody has a last-visit to compare it
 * against yet.
 */
function stampArrivals(
  previous: MarketNewsSnapshot | null,
  items: MarketNewsItem[],
): MarketNewsItem[] {
  const known = new Map(
    (previous?.items ?? []).map((item) => [storyKey(item), item.addedAt]),
  );
  const now = new Date().toISOString();
  const oldest = (previous?.items ?? []).reduce(
    (day, item) => (day && day <= item.date.slice(0, 10) ? day : item.date.slice(0, 10)),
    "",
  );
  return items.map((item) => {
    const key = storyKey(item);
    if (known.has(key)) return { ...item, addedAt: known.get(key) };
    // Older than everything held: the feed reaching further back, not a story
    // turning up. It carries no arrival, so nobody is told it is new.
    if (item.date.slice(0, 10) < oldest) return { ...item, addedAt: undefined };
    return { ...item, addedAt: now };
  });
}

/**
 * Stories this run brought in.
 *
 * Matched on the same key the feed dedupes by, so the same story arriving
 * from a second publisher is not counted twice. A first build has nothing to
 * compare against and brings in nothing: thirty days of headlines are the
 * archive, not an update.
 */
function newStories(
  previous: MarketNewsSnapshot | null,
  items: MarketNewsItem[],
): MarketNewsItem[] {
  if (!previous || previous.items.length === 0) return [];
  const known = new Set([
    ...previous.items.map(storyKey),
    ...(previous.announced ?? []),
  ]);
  return items.filter((item) => !known.has(storyKey(item)));
}

/**
 * How old a story may be and still be announced.
 *
 * Being new to the feed and being news are not the same thing. A source that
 * has just been added, or one that failed for a run and came back, hands over
 * everything it has — a month of it — and none of that happened just now. The
 * reader's phone should only go off for something that did.
 *
 * Yesterday still counts: a story filed late in the evening is reasonably
 * announced the next morning, and a publisher that states a day without an
 * hour is dated to midnight.
 */
const ANNOUNCE_MAX_AGE_DAYS = 1;

function recentEnoughToAnnounce(
  items: MarketNewsItem[],
  from: string,
): MarketNewsItem[] {
  return items.filter((item) => item.date.slice(0, 10) >= from);
}

/**
 * How many story keys the announcer remembers.
 *
 * Several times the page's own cap, which is the point: the memory has to
 * outlast the churn of stories moving off the page and back onto it. At a
 * hundred-odd bytes a key this is a couple of hundred kilobytes.
 */
const ANNOUNCED_MEMORY = 2_000;

/** Headlines to name in one push before it becomes a list nobody reads. */
const ANNOUNCE_LIMIT = 5;

/**
 * Tells the reader what has just been published.
 *
 * Takes the stories this run found that the announcer has not dealt with
 * before and announces the ones that are actually recent. The others are
 * silently accepted as dealt with: the caller records every story passed in
 * here, announced or not, which is what stops the next run reconsidering
 * them one by one for the rest of the month.
 */
async function announce(
  db: Db,
  unseen: MarketNewsItem[],
): Promise<void> {
  const fresh = recentEnoughToAnnounce(
    unseen,
    ulaanbaatarDaysAgo(ANNOUNCE_MAX_AGE_DAYS),
  );
  if (fresh.length === 0) return;

  // Every market story goes to everybody: a row in each reader's feed and a
  // push to every device. Asked for plainly — the news is market-wide by
  // nature, unlike a signal or a price move, which are only told to the
  // people holding or watching that company (see lib/personalAlerts.ts).
  // One row per story; one push per run, naming the first.
  const stories = fresh.slice(0, ANNOUNCE_LIMIT);
  await recordNotifications(
    db,
    stories.map((item) => ({
      title: item.title,
      body: `${item.source} · ${item.date.slice(0, 10)}`,
      url: item.url,
      kind: "news" as const,
    })),
  );

  const { notifications } = await getSettings(db);
  if (!notifications.pushEnabled) return;

  const [first] = stories;
  await sendPushToAll(db, {
    title: stories.length === 1 ? "Шинэ мэдээ" : `${stories.length} шинэ мэдээ`,
    body: first.title.slice(0, 120),
    url: stories.length === 1 ? first.url : "/news",
    tag: "mse-market-news",
  }).catch((err) => {
    console.error("news push failed", err);
    return null;
  });
}

/**
 * How many stories have arrived since the reader last opened the page.
 *
 * The page used to head itself "80 мэдээ", which was the cap on how many the
 * feed keeps rather than anything that had happened — the same number every
 * day once the window was full. What a reader wants to know is what is new
 * since they last looked.
 *
 * A reader who has never opened the page has nothing new: thirty days of
 * headlines are the archive, not an update.
 */
export function countNewSince(
  items: MarketNewsItem[],
  seenAt: Date | undefined,
): number {
  if (!seenAt) return 0;
  const since = seenAt.toISOString();
  return items.filter((item) => item.addedAt && item.addedAt > since).length;
}

/** Records that the reader has now seen the feed as it stands. */
export async function markNewsSeen(db: Db, userId: string): Promise<void> {
  await db
    .collection<User>("users")
    .updateOne({ _id: userId } as never, { $set: { newsSeenAt: new Date() } });
}

export const __testing = {
  byNewest,
  moment,
  newStories,
  recentEnoughToAnnounce,
  storyKey,
  dedupe,
  hostname,
  ANNOUNCE_MAX_AGE_DAYS,
  ANNOUNCED_MEMORY,
  announce,
  stampArrivals,
};
