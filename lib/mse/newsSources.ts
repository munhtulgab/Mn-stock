import type { Db } from "mongodb";
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import {
  fetchWithExtraCa,
  parsePemBundle,
  type PageResponse,
} from "@/lib/tls/extraCa";
import {
  fetchMarketInfoNews,
  isMarketInfoHost,
  newsToText,
} from "@/lib/marketinfo/news";
import {
  fetchTavanBogdNews,
  isTavanBogdHost,
  newsToText as tavanBogdNewsToText,
} from "@/lib/tavanbogd/news";
import {
  fetchBloombergTvNews,
  isBloombergTvHost,
  newsToText as bloombergTvNewsToText,
} from "@/lib/bloombergtv/news";
import { extractNextPayloadText } from "./nextPayload";
import { dateFromArticle, dateFromText, dateFromUrl } from "./newsDates";
import { fetchExchangeNews } from "./exchangeNews";
import {
  fetchWithApify,
  fetchWithCookie,
  fetchWithToken,
  pageSlug,
  type FacebookFetch,
  type FacebookSpend,
} from "./facebook";
import {
  FEED_PATHS,
  feedLinkFromHtml,
  feedToText,
  looksLikeFeed,
  parseFeed,
} from "./feed";

export interface NewsSourceExtract {
  url: string;
  text: string;
}

/** A headline found on a source page, with the link it points at. */
export interface NewsHeadline {
  title: string;
  url: string;
  /**
   * The item's body or standfirst, kept for matching rather than display.
   * A company is named in a headline far less often than in the story
   * itself, so matching titles alone drops most of what mentions it.
   */
  summary?: string;
  /**
   * Publication date as YYYY-MM-DD where the source states one. Feeds and
   * JSON APIs do; a headline scraped from an anchor usually does not, so
   * consumers that sort by date must tolerate it being absent.
   */
  date?: string;
}

export type NewsSourceStatus =
  | "ok"
  | "login_required"
  | "empty"
  | "http_error"
  | "tls_error"
  | "timeout"
  | "error";

export interface NewsSourceResult extends NewsSourceExtract {
  status: NewsSourceStatus;
  chars: number;
  headlines: NewsHeadline[];
  /** Which route produced the content. */
  via?: "feed" | "html" | "payload" | "api";
  /** Shown in settings when the source didn't yield anything usable. */
  reason?: string;
}

/**
 * A real browser string. Several Mongolian news sites sit behind bot
 * filters that answer a "compatible; SomeBot/1.0" agent with a challenge
 * page instead of the article list.
 */
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const TIMEOUT_MS = 15_000;

/**
 * Under this, a 200 response is a nav-only shell rather than an article
 * list — mse.mn itself renders client-side and yields zero body text.
 */
const MIN_TEXT_CHARS = 200;

/**
 * Sites that answer anonymous requests with a login page. Left to itself
 * the extractor would happily hand the LLM the words "Нууц үг / Нэвтрэх"
 * and call it news, so these are refused before a request is made.
 */
const LOGIN_WALLED_HOSTS = [
  "facebook.com",
  "instagram.com",
  "threads.net",
  "x.com",
  "twitter.com",
  "linkedin.com",
];

const FACEBOOK_HOSTS = ["facebook.com", "fb.com", "fb.watch"];

/** Every way in that the operator has configured, in preference order. */
interface FacebookCredentials {
  apifyToken?: string;
  cookie?: string;
  token?: string;
  db?: Db;
  /** What this read may cost. See {@link FacebookSpend}. */
  spend?: FacebookSpend;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

function hostMatches(host: string, list: string[]): boolean {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Facebook/Meta bounce anonymous readers through one of these. */
function isLoginUrl(url: string): boolean {
  return /\/(login|signin|sign_in|checkpoint)(\.php|\/|$|\?)/i.test(url);
}

const TLS_MESSAGE =
  "Сайтын SSL сертификатын гинж дутуу (intermediate certificate илгээдэггүй). " +
  "Хөтөч дээр хэвийн нээгддэг ч сервер талаас татах боломжгүй. Сайтын эзэн " +
  "сертификатаа бүрэн тохируулах хүртэл ашиглах боломжгүй.";

/**
 * A certificate chain the site itself serves incompletely fails here but not
 * in a browser, which quietly fetches the missing intermediate. Worth its own
 * status: it is neither a bot block nor an outage, and no retry will fix it.
 */
function isTlsFailure(err: unknown): boolean {
  const code = (err as { cause?: { code?: string } })?.cause?.code ?? "";
  return (
    /^(UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID)$/.test(
      code,
    ) || /certificate|SSL routines/i.test((err as Error)?.message ?? "")
  );
}

/**
 * Egress proxies surface an upstream TLS failure as their own 5xx with the
 * OpenSSL reason in the body, so the same misconfiguration has to be
 * recognised from a response as well as from a thrown error.
 */
function bodyShowsTlsFailure(body: string): boolean {
  return /TLS_error|CERTIFICATE_VERIFY_FAILED|X509_verify_cert/i.test(body);
}

/**
 * Anchor text often carries the article's timestamp ahead of the title,
 * because the link wraps both. Drop a leading RFC-822 or ISO date so the
 * headline reads as a headline, and report whether one was there: a date
 * beside a link is strong evidence the link is an article rather than a
 * menu entry, which lets a dated headline clear a lower length bar.
 *
 * The date itself comes back rather than being dropped on the floor. It was
 * being found, used to judge the link, and then discarded — while the page
 * that consumes these headlines was throwing every undated one away.
 */
function cleanHeadline(text: string): { title: string; dated: boolean; date?: string } {
  const stripped = text
    .replace(
      /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s*\d{1,2}\s+\w{3,}\s+\d{4}[\s,]*\d{0,2}:?\d{0,2}:?\d{0,2}\s*(?:[+-]\d{4}|GMT|UTC|Z)?\s*/i,
      "",
    )
    .replace(/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\s*/, "")
    .trim();
  const dated = stripped.length !== text.length;
  return {
    title: trimAge(stripped),
    dated,
    date: dated ? (dateFromText(text.slice(0, text.length - stripped.length)) ?? undefined) : undefined,
  };
}

/**
 * Drops the "2 цагийн өмнө" a listing prints under the headline and inside
 * the same link, so it does not read as part of the title. montsame.mn's
 * cards ended "… ХИЙЛЭЭ 1 өдөр", which is the card's furniture rather than
 * anything the story says.
 */
function trimAge(title: string): string {
  return title
    .replace(
      /\s+\d+\s*(?:минут|цаг|өдөр|хоног|долоо хоног|сар|жил)[а-яөүё]*(?:\s+өмнө)?$/i,
      "",
    )
    .trim();
}

/**
 * Long enough to be a headline rather than "Бидэнтэй холбогдох". Measured
 * against real Mongolian news sites: below ~25 characters an undated anchor
 * is almost always nav or footer boilerplate.
 */
const MIN_HEADLINE_CHARS = 25;
const MIN_DATED_HEADLINE_CHARS = 12;

/**
 * Rendered text below this is a shell — a header and a menu — rather than an
 * article list, and is worth comparing against a client-side payload.
 */
const SHELL_TEXT_CHARS = 1_500;

/**
 * Where a site keeps its articles when the address given was the bare root.
 * A dashboard-style home page (marketinfo.mn is one) renders its figures
 * through widgets and leaves nothing to read, while the news section is
 * ordinary server-rendered HTML — Google has those article pages indexed.
 */
const CONTENT_PATHS = ["/news", "/mn/news", "/news/list", "/en/news"];

function fail(
  url: string,
  status: NewsSourceStatus,
  reason: string,
): NewsSourceResult {
  return { url, status, text: "", chars: 0, headlines: [], reason };
}

/**
 * Anchor texts long enough to be a headline rather than a menu item. Gives
 * the company-news view real title/link pairs instead of a wall of text.
 *
 * Each one is dated where the page makes that possible, because the market
 * page drops what it cannot date and every HTML source on the installation
 * was arriving undated.
 */
export function extractHeadlines(
  $: cheerio.CheerioAPI,
  baseUrl: string,
): NewsHeadline[] {
  // Keyed by address, because one address is one story. A listing routinely
  // links the same article twice — once from its picture and once from its
  // headline — and keying by title as well let both through as two rows for
  // one story. The longer text wins: the picture's link is the one with
  // three words in it.
  const byUrl = new Map<string, NewsHeadline>();

  $("a").each((_, el) => {
    const raw = $(el).text().replace(/\s+/g, " ").trim();
    const { title, dated, date } = cleanHeadline(raw);
    const min = dated ? MIN_DATED_HEADLINE_CHARS : MIN_HEADLINE_CHARS;
    if (title.length < min || title.length > 250) return;
    const href = $(el).attr("href");
    // "%23" is "#" already encoded, which a menu built for a single-page app
    // routinely emits — tavanbogdcapital.com's one "headline" was a nav entry
    // linking there.
    if (!href || href.startsWith("#") || href === "%23" || href.startsWith("javascript:")) {
      return;
    }

    let absolute: string;
    try {
      absolute = new URL(href, baseUrl).toString();
    } catch {
      return;
    }
    // A link back to the page it sits on is navigation, not an article.
    if (absolute.replace(/[#?].*$/, "") === baseUrl.replace(/[#?].*$/, "")) return;

    const already = byUrl.get(absolute);
    if (already && already.title.length >= title.length) {
      // Keep the better title, but take a date from whichever card has one.
      already.date ??= date ?? dateFromUrl(absolute) ?? dateNear($, el) ?? undefined;
      return;
    }
    byUrl.set(absolute, {
      title,
      url: absolute,
      date:
        date ?? dateFromUrl(absolute) ?? dateNear($, el) ?? already?.date ?? undefined,
    });
  });

  return [...byUrl.values()];
}

/** How far up from the link to look for its date before giving up. */
const CARD_DEPTH = 4;

/**
 * The date printed on the card the link sits in.
 *
 * A listing puts the day beside the headline rather than inside the link, so
 * the search walks up a few ancestors — far enough to leave the anchor and
 * reach the article card.
 *
 * It stops the moment the ancestor holds a second article. One more step up
 * from a card is the list of cards, and the date found there belongs to
 * whichever story printed one first — so a story with no date of its own
 * would quietly take its neighbour's. Undated is the honest answer; the
 * article itself can be opened later to settle it.
 *
 * Four places per card, cheapest first: a `<time>` element's machine value,
 * a date attribute, the card's own visible text, and any dated URL inside it.
 * The last is not a stretch — unuudur.mn dates its thumbnails by upload day
 * and prints nothing on the card at all.
 */
function dateNear($: cheerio.CheerioAPI, el: AnyNode): string | null {
  let node = $(el);
  for (let up = 0; up <= CARD_DEPTH; up++) {
    // Only once the walk has left the anchor: the link's own text was
    // already read, and reading it again here would find nothing new.
    if (up > 0) {
      if (holdsAnotherArticle($, node)) return null;

      const found = dateFromText(node.text().replace(/\s+/g, " "));
      if (found) return found;

      for (const src of node.find("[src], [data-src]").toArray()) {
        const url = $(src).attr("src") ?? $(src).attr("data-src") ?? "";
        const dated = url && dateFromUrl(url);
        if (dated) return dated;
      }
    }

    const time = node.find("time").first();
    const stamp = time.attr("datetime") ?? time.text();
    if (stamp) {
      const found = dateFromText(stamp);
      if (found) return found;
    }

    for (const attr of ["data-date", "data-time", "data-published", "content"]) {
      const value = node.find(`[${attr}]`).first().attr(attr) ?? node.attr(attr);
      if (value) {
        const found = dateFromText(value);
        if (found) return found;
      }
    }

    const parent = node.parent();
    if (parent.length === 0) break;
    node = parent;
  }
  return null;
}

/** True once the container has grown to hold more than this one story. */
function holdsAnotherArticle($: cheerio.CheerioAPI, node: cheerio.Cheerio<AnyNode>): boolean {
  const targets = new Set<string>();
  for (const a of node.find("a").toArray()) {
    const href = $(a).attr("href");
    if (!href || href.startsWith("#") || href === "%23" || href.startsWith("javascript:")) {
      continue;
    }
    targets.add(href.replace(/[#?].*$/, ""));
    if (targets.size > 1) return true;
  }
  return false;
}

/** How long to wait on one article. Shorter than a listing: there are many. */
const ARTICLE_TIMEOUT_MS = 8_000;
/** How many at once, so a slow publisher does not serialise the batch. */
const ARTICLE_BATCH = 5;

/**
 * The dates of stories whose listing did not state one.
 *
 * The last resort behind `extractHeadlines`, and the only thing that works
 * for a site like montsame.mn, which prints no date on its front page and a
 * full timestamp on every article. It costs a request per story, so the
 * caller decides how many are worth opening — and should ask only about
 * stories it would publish if it had the date, rather than about every
 * anchor on the page.
 *
 * A story that cannot be dated is simply left undated; nothing here throws.
 */
export async function fetchArticleDates(
  urls: string[],
  options: { extraCaCerts?: string; limit?: number } = {},
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const wanted = [...new Set(urls)].slice(0, options.limit ?? 20);
  if (wanted.length === 0) return found;
  const extraCerts = options.extraCaCerts ? parsePemBundle(options.extraCaCerts) : [];

  for (let i = 0; i < wanted.length; i += ARTICLE_BATCH) {
    const batch = wanted.slice(i, i + ARTICLE_BATCH);
    await Promise.all(
      batch.map(async (url) => {
        try {
          const res = await fetch(url, {
            headers: BROWSER_HEADERS,
            redirect: "follow",
            signal: AbortSignal.timeout(ARTICLE_TIMEOUT_MS),
          });
          if (!res.ok) return;
          const date = dateFromArticle(await res.text());
          if (date) found.set(url, date);
        } catch (err) {
          if (!isTlsFailure(err)) return;
          try {
            const page = await fetchWithExtraCa(url, {
              extraCerts,
              headers: BROWSER_HEADERS,
              timeoutMs: ARTICLE_TIMEOUT_MS,
            });
            const date = dateFromArticle(page.body);
            if (date) found.set(url, date);
          } catch {
            // Undated, like it was before.
          }
        }
      }),
    );
  }

  return found;
}

/**
 * Facebook has no anonymous read path: every entry point redirects to a
 * login wall or returns a shell that fills itself in with JavaScript. A
 * saved page therefore needs either the operator's session cookie — which
 * reads any page the account can see — or a Graph API token, which reads
 * only the pages it was issued for. The cookie is tried first because that
 * is the one that makes an ordinary saved page work.
 */
async function fetchFacebook(
  url: string,
  credentials: FacebookCredentials,
): Promise<NewsSourceResult> {
  if (!pageSlug(url)) {
    return fail(url, "error", "Facebook хуудасны нэрийг линкээс уншиж чадсангүй.");
  }
  const { apifyToken, cookie, token, db, spend = "cached" } = credentials;
  if (!apifyToken && !cookie && !token) {
    return fail(
      url,
      "login_required",
      "Facebook нэвтрэлтгүйгээр уншигдахгүй. Тохиргоо дотор Apify түлхүүр " +
        "(үнэгүй), Facebook cookie эсвэл хандалтын токены аль нэгийг нэмвэл " +
        "хадгалсан хуудаснууд ажиллана.",
    );
  }

  let result: FacebookFetch = { posts: [] };
  // Cheapest to set up first; each is only tried if the one before it came
  // back with nothing, so a working route costs a single request.
  const routes: (() => Promise<FacebookFetch>)[] = [];
  if (apifyToken) routes.push(() => fetchWithApify(url, apifyToken, db, spend));
  // The frequent run reads Facebook out of storage and nowhere else. These
  // two cost no Apify credits, but they are still a request to Facebook from
  // the operator's own account, and one every few minutes from a scraped
  // session is how an account gets locked. The weekday run is what this app
  // takes posts with.
  if (spend !== "cached") {
    if (cookie) routes.push(() => fetchWithCookie(url, cookie));
    if (token) routes.push(() => fetchWithToken(url, token));
  }

  for (const route of routes) {
    const attempt = await route();
    if (attempt.posts.length > 0) {
      result = attempt;
      break;
    }
    result = { ...attempt, error: result.error ?? attempt.error };
  }

  if (result.posts.length === 0) {
    return fail(
      url,
      result.loginWall ? "login_required" : "empty",
      result.error ?? "Facebook хуудсанд бичвэртэй пост олдсонгүй.",
    );
  }

  const text = result.posts
    .map((p) => `[${p.date ?? ""}] ${p.text}`)
    .join("\n\n");
  return {
    url,
    status: "ok",
    via: "api",
    text,
    chars: text.length,
    headlines: result.posts.map((p) => ({
      title: p.text.slice(0, 200),
      url: p.url ?? url,
      date: p.date,
      // The whole post, so a company named halfway down it still matches.
      summary: p.text,
    })),
  };
}

/**
 * A full browser header set, not just a User-Agent. Bot filters score the
 * whole request: lemonpress.mn answers a bare two-header fetch with 403 from
 * a datacentre address while serving the same page to a browser.
 */
const BROWSER_HEADERS = {
  "User-Agent": USER_AGENT,
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "mn-MN,mn;q=0.9,en-US;q=0.8,en;q=0.7",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};

/**
 * Loads a page, retrying through the extra-CA path when the plain fetch trips
 * over a site that omits its intermediate certificate. `viaExtraCa` says which
 * route produced the answer, so the caller can tell "no certificate supplied
 * yet" apart from "supplied and still failing".
 */
async function loadPage(
  url: string,
  extraCerts: string[],
): Promise<PageResponse & { viaExtraCa: boolean; contentType?: string }> {
  try {
    const res = await fetch(url, {
      headers: BROWSER_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.text();
    // An egress proxy reports the upstream chain failure as its own 5xx, so
    // the retry has to trigger on that shape too, not just a thrown error.
    // Retry whenever the chain is the problem: the missing certificate is
    // usually recoverable from the site itself, no operator input needed.
    if (!res.ok && bodyShowsTlsFailure(body)) {
      return {
        ...(await fetchWithExtraCa(url, {
          extraCerts,
          headers: BROWSER_HEADERS,
          timeoutMs: TIMEOUT_MS,
        })),
        viaExtraCa: true,
      };
    }
    return {
      status: res.status,
      finalUrl: res.url,
      body,
      viaExtraCa: false,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  } catch (err) {
    if (isTlsFailure(err)) {
      return {
        ...(await fetchWithExtraCa(url, {
          extraCerts,
          headers: BROWSER_HEADERS,
          timeoutMs: TIMEOUT_MS,
        })),
        viaExtraCa: true,
      };
    }
    throw err;
  }
}

/** Builds a result from feed XML, or null when it holds no usable items. */
function fromFeed(
  url: string,
  xml: string,
  feedUrl: string,
): NewsSourceResult | null {
  const items = parseFeed(xml, feedUrl);
  if (items.length === 0) return null;
  const text = feedToText(items);
  return {
    url,
    status: "ok",
    text,
    chars: text.length,
    headlines: items.map((i) => ({
      title: i.title,
      url: i.url,
      date: i.date,
      summary: i.summary,
    })),
    via: "feed",
  };
}

/**
 * Locates a page's feed: the standard autodiscovery hint first, then the
 * handful of conventional paths, since none of the Mongolian outlets
 * checked publish the hint even when they do serve a feed.
 */
async function findFeed(
  $: cheerio.CheerioAPI | null,
  url: string,
  pageUrl: string,
  extraCerts: string[],
): Promise<NewsSourceResult | null> {
  const candidates: string[] = [];
  const advertised = $ ? feedLinkFromHtml($, pageUrl) : null;
  if (advertised) candidates.push(advertised);
  for (const path of FEED_PATHS) {
    try {
      candidates.push(new URL(path, new URL(pageUrl).origin).toString());
    } catch {
      // A malformed page URL just means one fewer candidate to try.
    }
  }

  const fetched = await Promise.all(
    candidates.map((candidate) =>
      loadPage(candidate, extraCerts).catch(() => null),
    ),
  );

  for (let i = 0; i < fetched.length; i++) {
    const res = fetched[i];
    if (!res || res.status < 200 || res.status >= 300) continue;
    if (!looksLikeFeed(res.body, res.contentType)) continue;
    const result = fromFeed(url, res.body, candidates[i]);
    if (result) return result;
  }
  return null;
}

/**
 * marketinfo.mn renders entirely on the client, so no amount of markup
 * reading helps — its news comes from the JSON API the site itself calls.
 */
async function fetchMarketInfo(url: string): Promise<NewsSourceResult> {
  try {
    const items = await fetchMarketInfoNews();
    const text = newsToText(items);
    return {
      url,
      status: "ok",
      text,
      chars: text.length,
      headlines: items.map((i) => ({
        title: i.title,
        url: i.url,
        date: i.date,
        summary: i.intro,
      })),
      via: "api",
      reason: "marketinfo.mn-ийн JSON API-аас уншлаа.",
    };
  } catch (err) {
    return fail(url, "error", `marketinfo API: ${(err as Error).message}`);
  }
}

/**
 * Same story at tavanbogdcapital.com: the markup is a shell whose articles
 * arrive from an API afterwards, so reading the page returned its navigation
 * menu and called it news.
 */
async function fetchTavanBogd(url: string): Promise<NewsSourceResult> {
  try {
    const items = await fetchTavanBogdNews();
    if (items.length === 0) {
      return fail(url, "empty", "tavanbogdcapital.com API хоосон хариу өглөө.");
    }
    const text = tavanBogdNewsToText(items);
    return {
      url,
      status: "ok",
      text,
      chars: text.length,
      headlines: items.map((i) => ({
        title: i.title,
        url: i.url,
        date: i.date,
        // Standfirst, tags and the article text: a company is named in the
        // piece far more often than in its headline.
        summary: `${i.brief} ${i.body}`.trim(),
      })),
      via: "api",
      reason: "tavanbogdcapital.com-ийн JSON API-аас уншлаа.",
    };
  } catch (err) {
    return fail(url, "error", `tavanbogdcapital API: ${(err as Error).message}`);
  }
}

/**
 * Bloomberg TV Mongolia, likewise a shell over an API — and the one source
 * that can be asked about a company directly rather than filtered after the
 * fact, which is how a story older than the front page is reached at all.
 */
async function fetchBloombergTv(
  url: string,
  searchTerms: string[],
): Promise<NewsSourceResult> {
  try {
    const items = await fetchBloombergTvNews(searchTerms);
    if (items.length === 0) {
      return fail(url, "empty", "bloombergtv.mn API хоосон хариу өглөө.");
    }
    const text = bloombergTvNewsToText(items);
    return {
      url,
      status: "ok",
      text,
      chars: text.length,
      headlines: items.map((i) => ({
        title: i.title,
        url: i.url,
        date: i.date || undefined,
        summary: i.description,
      })),
      via: "api",
      reason: searchTerms.length
        ? `bloombergtv.mn-ийн JSON API (хайлт: ${searchTerms.slice(0, 2).join(", ")}).`
        : "bloombergtv.mn-ийн JSON API-аас уншлаа.",
    };
  } catch (err) {
    return fail(url, "error", `bloombergtv API: ${(err as Error).message}`);
  }
}

/** The exchange, whatever path the operator saved it under. */
function isExchangeHost(host: string): boolean {
  return host === "mse.mn" || host.endsWith(".mse.mn");
}

/**
 * The exchange's own newsroom, read the way the rest of the app reads it.
 *
 * Adding mse.mn as a source used to report "empty": the news page renders
 * its list in the browser and publishes no feed, so the scraper found a
 * shell. The app has known how to read that newsroom all along — it is the
 * same endpoint the market-news page already calls — and the only thing
 * missing was pointing a configured source at it. It answers on any mse.mn
 * address, including the /mn/news the site used to serve and now 404s.
 */
async function fetchExchange(url: string): Promise<NewsSourceResult> {
  try {
    const items = await fetchExchangeNews(60);
    if (items.length === 0) {
      return fail(url, "empty", "Биржийн мэдээний жагсаалт хоосон байна.");
    }
    return {
      url,
      status: "ok",
      via: "html",
      text: items.map((n) => `${n.date} ${n.title}. ${n.description}`).join("\n"),
      chars: items.reduce((n, i) => n + i.title.length + i.description.length, 0),
      headlines: items.map((n) => ({
        title: n.title,
        url: n.url,
        date: n.date,
        summary: n.description,
      })),
      reason: "Биржийн мэдээний хуудаснаас уншлаа.",
    };
  } catch (err) {
    return fail(url, "error", `Биржийн мэдээ: ${(err as Error).message}`);
  }
}

/**
 * Reads a site's news section when the address configured was its root and
 * that root turned out to be an empty shell. Only ever a fallback, and the
 * address that actually produced the text is reported back.
 */
async function tryContentPaths(
  url: string,
  extraCerts: string[],
): Promise<NewsSourceResult | null> {
  let origin: string;
  let path: string;
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    path = parsed.pathname;
  } catch {
    return null;
  }
  if (path !== "/" && path !== "") return null;

  for (const candidate of CONTENT_PATHS) {
    const target = `${origin}${candidate}`;
    const res = await loadPage(target, extraCerts).catch(() => null);
    if (!res || res.status < 200 || res.status >= 300) continue;

    const $ = cheerio.load(res.body);
    const headlines = extractHeadlines($, res.finalUrl || target);
    $("script, style, noscript, svg").remove();
    const rendered = $("body").text().replace(/\s+/g, " ").trim();

    // The section may itself be client-rendered; recover its payload too.
    const payload =
      rendered.length < SHELL_TEXT_CHARS ? extractNextPayloadText(res.body) : "";
    const usePayload =
      payload.length >= MIN_TEXT_CHARS && payload.length > rendered.length * 2;
    const text = usePayload ? payload : rendered;
    if (text.length < MIN_TEXT_CHARS) continue;

    return {
      url,
      status: "ok",
      text,
      chars: text.length,
      headlines,
      via: usePayload ? "payload" : "html",
      reason: `Үндсэн хуудас хоосон тул ${candidate} хэсгээс уншлаа.`,
    };
  }
  return null;
}

/** Hosts whose name did not resolve, and when that was last found. */
const missingHosts = new Map<string, number>();
const MISSING_TTL_MS = 6 * 60 * 60 * 1000;
const MISSING_MESSAGE = "Ийм хаягтай сайт олдсонгүй. Линкээ шалгана уу.";

/** Whether a fetch failed because the name does not exist at all. */
function addressMissing(err: unknown): boolean {
  const cause = (err as { cause?: { code?: string } })?.cause;
  return cause?.code === "ENOTFOUND";
}

/**
 * Fetch a user-configured news page and return its visible text plus the
 * headlines it links to. Arbitrary news sites share no structure, so the
 * text goes to the LLM verbatim and it judges relevance itself.
 */
async function extractOne(
  url: string,
  facebook: FacebookCredentials = {},
  extraCerts: string[] = [],
  searchTerms: string[] = [],
): Promise<NewsSourceResult> {
  const host = hostOf(url);
  if (!host) return fail(url, "error", "Линк буруу байна.");
  if (hostMatches(host, FACEBOOK_HOSTS)) return fetchFacebook(url, facebook);
  if (isExchangeHost(host)) return fetchExchange(url);
  if (isMarketInfoHost(host)) return fetchMarketInfo(url);
  if (isTavanBogdHost(host)) return fetchTavanBogd(url);
  if (isBloombergTvHost(host)) return fetchBloombergTv(url, searchTerms);
  if (hostMatches(host, LOGIN_WALLED_HOSTS)) {
    return fail(
      url,
      "login_required",
      "Энэ сайт нэвтрэлт шаарддаг тул нийтийн хандалтаар агуулга уншигдахгүй.",
    );
  }

  const missingSince = missingHosts.get(host);
  if (missingSince !== undefined && Date.now() - missingSince < MISSING_TTL_MS) {
    return fail(url, "error", MISSING_MESSAGE);
  }

  // The page fetch and the feed hunt are separate chances at the same source.
  // A homepage that bot-blocks or renders client-side says nothing about
  // whether the publisher also serves a feed — lemonpress.mn answers 403 on
  // the page and 200 on /rss.xml — so a failure here is held, not returned.
  let page: Awaited<ReturnType<typeof loadPage>> | null = null;
  let failure: NewsSourceResult | null = null;

  try {
    const res = await loadPage(url, extraCerts);
    if (isLoginUrl(res.finalUrl)) {
      return fail(url, "login_required", "Нэвтрэх хуудас руу шилжүүлсэн байна.");
    }
    if (res.status >= 200 && res.status < 300) {
      page = res;
    } else if (bodyShowsTlsFailure(res.body)) {
      failure = fail(url, "tls_error", TLS_MESSAGE);
    } else {
      failure = fail(
        url,
        "http_error",
        `Сайт ${res.status} хариу буцаалаа${res.status === 403 || res.status === 429 ? " (бот хамгаалалт байж магадгүй)" : ""}.`,
      );
    }
  } catch (err) {
    if (addressMissing(err)) {
      // Not an outage: there is no such site. Said once and left alone for a
      // while, since neither the page nor a feed of it can answer.
      console.warn(`news source ${host} has no address; not asked again for six hours`);
      missingHosts.set(host, Date.now());
      return fail(url, "error", MISSING_MESSAGE);
    }
    console.error(`news source fetch failed for ${url}`, err);
    failure =
      err instanceof Error && err.name === "TimeoutError"
        ? fail(
            url,
            "timeout",
            `Хугацаа хэтэрлээ (${TIMEOUT_MS / 1000}s дотор хариу ирсэнгүй).`,
          )
        : isTlsFailure(err)
          ? fail(url, "tls_error", TLS_MESSAGE)
          : fail(url, "error", (err as Error).message);
  }

  // The address itself may already be a feed, if that's what was configured.
  if (page && looksLikeFeed(page.body, page.contentType)) {
    const direct = fromFeed(url, page.body, page.finalUrl || url);
    if (direct) return direct;
  }

  const $ = page ? cheerio.load(page.body) : null;

  // Prefer the publisher's own feed over the rendered page: same articles,
  // with dates and summaries and none of the nav furniture. Runs even when
  // the page itself never loaded.
  const feed = await findFeed($, url, page?.finalUrl || url, extraCerts);
  if (feed) return feed;

  if (!page || !$) {
    return failure ?? fail(url, "error", "Агуулга татаж чадсангүй.");
  }

  $("script, style, noscript, svg").remove();
  const text = $("body").text().replace(/\s+/g, " ").trim();

  // A client-rendered page leaves a nav-only shell in the markup and ships
  // its copy in the RSC payload instead. Judge by how thin the rendered text
  // is, not merely by whether it is empty: invest.tdbs.mn renders 487
  // characters of menu over some 58,000 characters of payload.
  if (text.length < SHELL_TEXT_CHARS) {
    const payloadText = extractNextPayloadText(page.body);
    if (
      payloadText.length >= MIN_TEXT_CHARS &&
      payloadText.length > text.length * 2
    ) {
      return {
        url,
        status: "ok",
        text: payloadText,
        chars: payloadText.length,
        // The payload carries prose, not title/link pairs worth trusting.
        headlines: extractHeadlines($, page.finalUrl || url),
        via: "payload",
      };
    }
  }

  if (text.length < MIN_TEXT_CHARS) {
    const section = await tryContentPaths(url, extraCerts);
    if (section) return section;
    return fail(
      url,
      "empty",
      "Хуудсаас текст олдсонгүй — агуулгаа JavaScript-ээр ачаалладаг ба RSS feed нь ч олдсонгүй.",
    );
  }

  return {
    url,
    status: "ok",
    text,
    chars: text.length,
    headlines: extractHeadlines($, page.finalUrl || url),
    via: "html",
  };
}

/** Every configured source with its outcome, failures included. */
export async function fetchNewsSources(
  urls: string[],
  options: {
    apifyToken?: string;
    facebookToken?: string;
    facebookCookie?: string;
    extraCaCerts?: string;
    /** Lets the Facebook scrape cache its result instead of re-running. */
    db?: Db;
    /**
     * Company names to ask sources about directly. Only sources with their
     * own search use them; the rest are filtered after fetching as before.
     */
    searchTerms?: string[];
    /**
     * What the Facebook sources in this list may cost. Defaults to reusing
     * the stored posts; see {@link FacebookSpend}.
     */
    facebook?: FacebookSpend;
  } = {},
): Promise<NewsSourceResult[]> {
  const extraCerts = options.extraCaCerts
    ? parsePemBundle(options.extraCaCerts)
    : [];
  const facebook: FacebookCredentials = {
    apifyToken: options.apifyToken,
    cookie: options.facebookCookie,
    token: options.facebookToken,
    db: options.db,
    spend: options.facebook,
  };
  return Promise.all(
    urls.map((url) => extractOne(url, facebook, extraCerts, options.searchTerms ?? [])),
  );
}

/** Just the sources that produced usable text, for the AI prompt. */
export function usableExtracts(results: NewsSourceResult[]): NewsSourceExtract[] {
  return results
    .filter((r) => r.status === "ok")
    .map(({ url, text }) => ({ url, text }));
}

/** The trading name without its legal form or quote marks. */
function bareName(name: string): string {
  return name
    .replace(/\s*(ХК|ХХК|АА|ТӨХК|ТӨААТҮГ)\s*$/i, "")
    .replace(/["“”'']/g, "")
    .trim();
}

/** Short words carry no identity: "Их", "Сүү", "Ард" name half the market. */
const MIN_DISTINCTIVE_CHARS = 5;

/**
 * First words that belong to exactly one listed company.
 *
 * Writers rarely give a company its registered name in full — a post says
 * "Инновэйшн ХК", not "Инновэйшн инвестмент ХК" — so the leading word is
 * worth matching on. Only when it is unique, though: 19 listings begin with
 * "Монгол" and 12 with "Дархан", and matching those would file every
 * mention of the country under a dozen unrelated companies.
 */
export function distinctiveNameWords(names: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const name of names) {
    const first = bareName(name).split(/\s+/)[0]?.toLowerCase() ?? "";
    if (first.length < MIN_DISTINCTIVE_CHARS) continue;
    counts.set(first, (counts.get(first) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n === 1).map(([word]) => word));
}

/** A term is either a phrase to find or a shape to recognise. */
export type MatchTerm = string | RegExp;

/** How a Mongolian listing is written: the form follows the name. */
const COMPANY_FORMS = "ХК|ХХК|ББСБ|ТӨХК|банк";

/** Room for the rest of a registered name between the two. */
const NAME_TAIL_CHARS = 24;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Search terms for a company: its ticker, the trading name with the legal
 * form dropped so "Бодь Даатгал ХК" also matches "Бодь Даатгал", and — when
 * it identifies this company alone — the name's first word.
 *
 * That first word is required to be followed by a company form, because
 * uniqueness among registered names says nothing about uniqueness in
 * Mongolian: TDB is "Худалдаа Хөгжлийн банк" and SBM is "Төрийн Банк", and
 * on their own those words picked up "дэлхийн худалдааны байгууллага" and
 * "БНХАУ-ын төрийн өмчит SAIC Motor". Demanding the form leaves
 * "Инновэйшн ХК" matching while those two do not.
 */
/**
 * What a listing is about, where the news never calls it by its name.
 *
 * Every other rule here works from the company's own name, because that is
 * what a story about a company says. A fund that holds one thing is the
 * exception: ALTT is "Гоулд Траст Хамтын биржээр арилжаалагддаг хөрөнгө
 * оруулалтын сан", and nothing written about what moves it — the gold price,
 * a central bank buying, an ounce in dollars — contains any of that. Matched
 * on its name alone it had no news at all, while the news that decides its
 * price ran past it every day.
 *
 * The other half of the same problem is a fund the market never calls by
 * its registered name at all. FTI is "Фьючер Тек Инновэйшн Хамтын биржээр
 * арилжаалагддаг хөрөнгө оруулалтын сан" on the exchange, and not one
 * sentence written about it says that: its launch coverage says “FTI ETF”
 * and "Future Tech Innovation" (FTI) ETF, and the fund's own site says
 * "Фьючер Тек Инновэйшн ETF". Those are still the fund's own names — the
 * short forms print uses — rather than a theme it has been widened to.
 *
 * Kept to a listing's subject where that subject is a commodity, and to its
 * own names otherwise. A company's own affairs are what its name finds;
 * widening a company to a theme would file the whole sector under it.
 */
interface Subject {
  /**
   * Sent to sources that search their own archive, in this order.
   *
   * Separate from the patterns below, and the half that was missing. The
   * searchable sources are handed the string terms only — a regular
   * expression is meaningless as a query — so ALTT was being asked about
   * "ALTT" and its registered name, which is nothing either site has ever
   * printed, while the archive full of gold stories went unqueried. Only the
   * first two are used (see MAX_SEARCHES), so a fund's own subject has to
   * come ahead of the name that finds nothing.
   */
  search: string[];
  /** Matched against everything fetched, however it was found. */
  match: MatchTerm[];
}

const SUBJECTS: Record<string, Subject> = {
  // Gold, in the forms Mongolian writes it.
  //
  // Suffixed explicitly rather than matched as a prefix: Mongolian glues its
  // endings on, so "алт" has to reach "алтны" and "алтаар" — but a prefix
  // also reaches "Алтай" and "Алтанбулаг", which are a province and a border
  // town. Listing the endings keeps the metal and leaves the places out.
  //
  // And a company form just after it means the word is a name rather than
  // the metal. Found against live sources: a piece on power stations and tax
  // exemptions came back as gold news because the man interviewed chairs
  // "Монголын Алт" (МАК) ХХК. Only a run of punctuation may sit between, so
  // "алт олборлогч ХХК" — a sentence about the metal — still counts.
  ALTT: {
    // The two the fund is actually held for, and both measured against the
    // live archive: "алтны үнэ" returns "Алтны үнэ унц нь $2500 давж, дахин
    // шинэ дээд түвшинд хүрлээ", and "алтны нөөц" returns "ОХУ-ын Төв банкны
    // алтны нөөц 2020 оноос хойших доод түвшинд хүрэв". A bare "алт" returns
    // nineteen hundred, which is the archive rather than an answer.
    search: ["алтны үнэ", "алтны нөөц"],
    match: [
      /(?<![\p{L}\p{N}])алт(?:ны|наас|анд|аар|ыг|ад|тай)?(?![\p{L}\p{N}])(?![^\p{L}\p{N}]{0,12}(?:ХХК|ХК|МАК))/iu,
      /(?<![\p{L}\p{N}])үнэт\s+метал[\p{L}]*/iu,
      /(?<![\p{L}\p{N}])gold(?![\p{L}\p{N}])/iu,
      /(?<![\p{L}\p{N}])XAU(?![\p{L}\p{N}])/iu,
      // The fund's own short name, which its registered one buries.
      /(?<![\p{L}\p{N}])Гоулд(?![\p{L}\p{N}])/iu,
    ],
  },

  // The tech fund, under the names it is actually written about by.
  //
  // Names rather than a subject, deliberately. FTI tracks an index of
  // seventeen US ETFs — Nasdaq 100, semiconductors, defence, copper,
  // uranium — and matching that theme would file every story about American
  // technology under a Mongolian listing. What the registration misses here
  // is narrower than a subject: it is the fund itself, written the way the
  // market writes it.
  FTI: {
    // The ticker is asked about already, as a term of its own. These are the
    // two phrases the coverage carries: the exchange's registered name is
    // what nobody prints, so on it alone the fund's own launch stories went
    // unfound.
    search: ["FTI ETF", "Future Tech Innovation"],
    match: [
      /(?<![\p{L}\p{N}])Future\s+Tech\s+Innovation(?![\p{L}\p{N}])/iu,
      // Two words deep rather than the whole name. Mongolian glues its
      // endings onto the last word, so "Фьючер Тек Инновэйшн ETF-ийн" and
      // "Фьючер Тек Инновэйшн Индексийн" are the same fund written two ways
      // and only the front of it is constant. The leading boundary is what
      // keeps out "фьючерс" — the futures contract, which the commodity
      // desks write about every week.
      /(?<![\p{L}\p{N}])Фьюч[еэ]р\s+Т[еэ]к(?![\p{L}\p{N}])/iu,
    ],
  },
};

export function companyMatchTerms(
  symbol: string,
  name: string,
  distinctiveWords?: Set<string>,
): MatchTerm[] {
  const bare = bareName(name);
  const first = bare.split(/\s+/)[0] ?? "";
  const terms: MatchTerm[] = [symbol, bare, name].filter((t) => t.length >= 3);

  if (first && first !== bare && distinctiveWords?.has(first.toLowerCase())) {
    terms.push(
      new RegExp(
        `${escapeRegExp(first)}[^\\n.!?]{0,${NAME_TAIL_CHARS}}?(?:${COMPANY_FORMS})`,
        "i",
      ),
    );
  }
  return [...terms, ...(SUBJECTS[symbol.toUpperCase()]?.match ?? [])];
}

/**
 * What to ask a source that searches its own archive.
 *
 * The subject first, then the name: only the first couple of queries are
 * used, and for a fund the name is the one that finds nothing. Derived here
 * rather than at each call site, which used to filter the match terms down
 * to their strings and so could only ever ask about the name.
 */
export function companySearchTerms(
  symbol: string,
  name: string,
  distinctiveWords?: Set<string>,
): string[] {
  const subject = SUBJECTS[symbol.toUpperCase()]?.search ?? [];
  const named = companyMatchTerms(symbol, name, distinctiveWords).filter(
    (t): t is string => typeof t === "string",
  );
  return [...subject, ...named];
}

/** Headlines that name the company, deduplicated across all sources. */
export function matchHeadlines(
  results: NewsSourceResult[],
  terms: MatchTerm[],
): (NewsHeadline & { source: string })[] {
  // A name has to be a word, not a run of letters inside one. Three-letter
  // tickers are the problem: "АПУ" sits inside "Стартапуудад" and "Сүү"
  // inside "сүүлийн", and both filed unrelated stories under a company.
  // Mongolian separates the suffix from a company name with a space or a
  // hyphen — "Сүү ХК-ийн", "АПУ-гийн", "“Бодь даатгал” ХК" — so requiring
  // a non-letter on each side keeps the real mentions and drops the rest.
  const needles = terms
    .filter((t): t is string => typeof t === "string")
    .map(
      (t) =>
        new RegExp(
          `(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
          "iu",
        ),
    );
  const patterns = terms.filter((t): t is RegExp => t instanceof RegExp);
  const seen = new Set<string>();
  const matches: (NewsHeadline & { source: string })[] = [];

  for (const result of results) {
    if (result.status !== "ok") continue;
    const source = hostOf(result.url) ?? result.url;
    for (const headline of result.headlines) {
      const haystack = `${headline.title} ${headline.summary ?? ""}`;
      const named =
        needles.some((n) => n.test(haystack)) || patterns.some((p) => p.test(haystack));
      if (!named) continue;
      // Keyed by title as well as address: a Facebook page's posts share the
      // page's URL when no permalink is present, and keying on the URL alone
      // let one post stand for the whole page.
      const key = `${headline.url}|${headline.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ ...headline, source });
    }
  }
  return matches;
}
