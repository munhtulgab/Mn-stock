import * as cheerio from "cheerio";
import { fetchMseSitePage, SITE } from "./client";

/**
 * The exchange's own newsroom.
 *
 * `fetchCompanyNews` reads the notices listed on one security's profile; this
 * is the market-wide feed the site itself shows at /news — daily trading
 * reports, primary-market results, listing and dividend notices.
 *
 * It is read off the page. Until autumn 2026 it came from the site's internal
 * data fetcher, which went when the exchange rebuilt its site; what replaced
 * it is under /_next and /api, which the site's robots.txt asks automated
 * readers to leave alone. The newsroom's own pages it allows, and they arrive
 * with the list already in them, nine stories to a page.
 */

export interface ExchangeNewsItem {
  title: string;
  /** The exchange's standfirst, a sentence or two. */
  description: string;
  /** YYYY-MM-DD as stated. */
  date: string;
  url: string;
}

function clean(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * The last part of an article's address, which is what names it.
 *
 * Null for the numbered addresses of the old site: those answer "Хуудас
 * олдсонгүй" now, so an item still carrying one has nothing to be read from.
 */
export function articleSlug(url: string): string | null {
  const match = /^https?:\/\/(?:www\.)?mse\.mn\/news\/([^/?#]+)/.exec(url);
  return match && !/^\d+$/.test(match[1]) ? match[1] : null;
}

/** "2026 оны 12 сарын 28" or "2026-12-28", as `2026-12-28`. */
function statedDate(text: string): string | null {
  const match =
    /^(\d{4})\s*оны\s*(\d{1,2})\s*(?:дугаар|дүгээр)?\s*сарын\s*(\d{1,2})$/i.exec(text) ??
    /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

/** The labels a card carries besides its own words. */
const BADGES = new Set([
  "Шинэ мэдээ",
  "Зах зээл",
  "Мэдээ мэдээлэл",
  "Ногдол ашиг",
  "Хувьцаат компани",
  "Үйл явдал",
  "Нийтлэл, ярилцлага",
  "Дүрст",
  "Дэлгэрэнгүй",
]);

/**
 * The stories on one page of the newsroom.
 *
 * Each card is one link holding a picture, a category, a date, the headline
 * and the standfirst — in that order on every card but the first, which puts
 * the date last. So the parts are told apart by what they are and not by
 * where they stand: the date reads as one, the labels are a known set, and
 * the headline is the first thing left.
 */
export function parseNewsPage(html: string): ExchangeNewsItem[] {
  const $ = cheerio.load(html);
  const items = new Map<string, ExchangeNewsItem>();

  $("a[href]").each((_, link) => {
    let url: string;
    try {
      url = new URL($(link).attr("href")!, SITE).toString();
    } catch {
      return;
    }
    if (!articleSlug(url) || items.has(url)) return;

    let date: string | null = null;
    const words: string[] = [];
    $(link)
      .find("*")
      .addBack()
      .each((_, el) => {
        const own = clean(
          $(el)
            .contents()
            .filter((_, node) => node.type === "text")
            .text(),
        );
        if (!own || own === "·") return;
        const stated = statedDate(own);
        if (stated) date ??= stated;
        else if (!BADGES.has(own)) words.push(own);
      });

    const alt = clean($(link).find("img[alt]").first().attr("alt"));
    const title = words.find((w) => w === alt) ?? words[0] ?? alt;
    if (!title || !date) return;
    items.set(url, {
      title,
      description: words.find((w) => w !== title) ?? "",
      date,
      url,
    });
  });

  return [...items.values()];
}

/** Stories to a page, as the site lays them out. */
const PER_PAGE = 9;
/** Pages one call for "the latest" may cost. */
const LATEST_PAGES = 5;
/**
 * How long a page of the list is reused.
 *
 * The news tab asks for this on every render. The exchange publishes a
 * handful of stories a day, so ten minutes is never far behind it.
 */
const PAGE_TTL_MS = 10 * 60 * 1000;
const pages = new Map<number, { at: number; items: Promise<ExchangeNewsItem[]> }>();

function newsPage(page: number): Promise<ExchangeNewsItem[]> {
  const held = pages.get(page);
  if (held && Date.now() - held.at < PAGE_TTL_MS) return held.items;

  const items = fetchMseSitePage(page === 1 ? "/news" : `/news?page=${page}`).then(
    (html) => {
      const found = parseNewsPage(html);
      // The newsroom is never empty, so a page with nothing on it is a page
      // this can no longer read — which has to be said, not stored.
      if (found.length === 0) throw new Error(`no stories read from news page ${page}`);
      return found;
    },
  );
  pages.set(page, { at: Date.now(), items });
  items.catch(() => {
    if (pages.get(page)?.items === items) pages.delete(page);
  });
  return items;
}

function distinct(items: ExchangeNewsItem[]): ExchangeNewsItem[] {
  return [...new Map(items.map((item) => [item.url, item])).values()];
}

/** The latest stories, newest first. */
export async function fetchExchangeNews(limit = 30): Promise<ExchangeNewsItem[]> {
  const count = Math.min(Math.ceil(limit / PER_PAGE), LATEST_PAGES);
  // The first page is the answer; the rest only lengthen it.
  const [first, ...rest] = await Promise.all(
    Array.from({ length: count }, (_, i) =>
      i === 0 ? newsPage(1) : newsPage(i + 1).catch(() => []),
    ),
  );
  return distinct([first, ...rest].flat()).slice(0, limit);
}

/**
 * A ceiling on the walk back, so a list that stops moving cannot spin. Sixty
 * pages is about four months of the newsroom.
 */
const MAX_PAGES = 60;

/** Everything published since `from`, one page at a time. */
export async function fetchExchangeNewsSince(from: string): Promise<ExchangeNewsItem[]> {
  const all: ExchangeNewsItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = await newsPage(page);
    all.push(...items);
    if (items.some((item) => item.date < from)) break;
  }
  return distinct(all).filter((item) => item.date >= from);
}

/* -------------------------------------------------------------------------
   One article, in full.

   The listing gives a headline and a standfirst; the report itself — how many
   companies rose, which ones moved furthest, what the bond and mining
   sessions did — is only on the article's own page. Its editor HTML is
   turned into paragraphs and bullets here so the page can render it as its
   own markup rather than trusting a foreign document's tags.
   ------------------------------------------------------------------------- */

/**
 * One paragraph, one bullet, or one table of an article's body.
 *
 * The weekly review is largely tables — the week's most-active securities,
 * its biggest movers — and reading those cell by cell as if they were
 * sentences turns a five-paragraph article into four hundred fragments, so
 * a table stays a table.
 */
export type ArticleBlock =
  | { kind: "p" | "li"; text: string }
  | { kind: "table"; rows: string[][] };

export interface ExchangeArticle {
  /** The article's name in its address; see {@link articleSlug}. */
  id: string;
  title: string;
  /** YYYY-MM-DD as stated. */
  date: string;
  url: string;
  body: ArticleBlock[];
}

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

function decode(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code = name[1]?.toLowerCase() === "x"
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Tags stripped, entities decoded, runs of space collapsed. */
function plain(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Editor HTML to blocks. Splitting on the closing tag rather than parsing:
 * the exchange's articles are paragraphs, lists, tables and inline styling,
 * and what is wanted from them is the text with its breaks kept.
 */
function articleBlocks(html: string): ArticleBlock[] {
  const withoutCode = html.replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, "");
  const blocks: ArticleBlock[] = [];

  // Tables come out whole first, so what is left is prose and can be split on
  // its own closing tags without a table's cells joining in.
  let last = 0;
  const tables = /<table[\s\S]*?<\/table\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tables.exec(withoutCode))) {
    blocks.push(...proseBlocks(withoutCode.slice(last, match.index)));
    const rows = tableRows(match[0]);
    if (rows.length > 0) blocks.push({ kind: "table", rows });
    last = match.index + match[0].length;
  }
  blocks.push(...proseBlocks(withoutCode.slice(last)));

  return blocks;
}

function proseBlocks(html: string): ArticleBlock[] {
  const blocks: ArticleBlock[] = [];
  // A list item holding a paragraph would otherwise close twice and leave a
  // stray empty bullet, so the inner paragraph's close is dropped first.
  const flattened = html.replace(/<\/p\s*>\s*(?=<\/li\s*>)/gi, "");

  const closes = /<\/(p|li|h[1-6]|div)\s*>/gi;
  let last = 0;
  let match: RegExpExecArray | null;
  const push = (tag: string, chunk: string) => {
    const text = plain(chunk);
    // A paragraph holding one non-breaking space is a spacer, not a sentence.
    if (text) blocks.push({ kind: tag === "li" ? "li" : "p", text });
  };

  while ((match = closes.exec(flattened))) {
    push(match[1].toLowerCase(), flattened.slice(last, match.index));
    last = match.index + match[0].length;
  }
  push("p", flattened.slice(last));
  return blocks;
}

function tableRows(html: string): string[][] {
  const rows: string[][] = [];
  for (const [, row] of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = [...row.matchAll(/<(t[dh])[^>]*>([\s\S]*?)<\/\1\s*>/gi)].map(
      (cell) => plain(cell[2]),
    );
    if (cells.some((cell) => cell.length > 0)) rows.push(cells);
  }
  return rows;
}

/**
 * An article out of its page: the headline, the day under it, and the body —
 * the element holding most of the page's paragraphs and tables, which is what
 * tells it from the standfirst and the furniture around it.
 */
export function parseArticlePage(html: string, id: string): ExchangeArticle | null {
  const $ = cheerio.load(html);
  const heading = $("h1").first();
  const title = clean(heading.text());
  if (!title) return null;
  const main = heading.closest("main").length > 0 ? heading.closest("main") : $("body");

  let date = "";
  main.find("*").each((_, el) => {
    if (date || $(el).children().length > 0) return;
    date = statedDate(clean($(el).text())) ?? "";
  });

  let body: ReturnType<typeof main.find> | null = null;
  let most = 0;
  main.find("div, article, section").each((_, el) => {
    if ($(el).find("h1").length > 0) return;
    const parts = $(el).children("p, ul, ol, table, h2, h3, h4, div:has(> table)").length;
    if (parts > most) {
      most = parts;
      body = $(el) as unknown as typeof body;
    }
  });
  if (!body || !date) return null;

  return {
    id,
    title,
    date,
    url: `${SITE}/news/${id}`,
    body: articleBlocks($.html(body)),
  };
}

export async function fetchExchangeArticle(id: string): Promise<ExchangeArticle | null> {
  return parseArticlePage(await fetchMseSitePage(`/news/${id}`), id);
}
