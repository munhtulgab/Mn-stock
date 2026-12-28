const PORTAL = "https://open.mse.mn";
/** The exchange's public site, for its newsroom. */
export const SITE = "https://mse.mn";
const TIMEOUT_MS = 15_000;
const USER_AGENT =
  "Mozilla/5.0 (compatible; MseRateAdvisor/1.0; +https://mse.mn)";

/**
 * The exchange answered, and the answer was no.
 *
 * Kept apart from an ordinary failure because the response to it is
 * different. A page that timed out is worth asking for again; a site that
 * refuses this app is not, and asking for the next fifty companies' pages
 * after it has refused three only adds to whatever made it refuse.
 */
export class MseRefusedError extends Error {
  constructor(
    readonly path: string,
    readonly status: number | null,
  ) {
    super(
      status === null
        ? `MSE not asked: ${path} (refused recently)`
        : `MSE fetch failed: ${path} -> ${status}`,
    );
    this.name = "MseRefusedError";
  }
}

/** Refusals in a row before a kind of page is left alone for a while. */
const REFUSALS_BEFORE_PAUSE = 3;
const PAUSE_MS = 15 * 60 * 1000;

/**
 * Counted per kind of page rather than for the site. On 20 December 2026 the
 * trading table began answering 403 for every company; that says nothing
 * about the directory or a company's own page, and neither should stop being
 * read because of it.
 */
const refusals = new Map<string, { count: number; pausedUntil: number }>();

/**
 * `/securities/90/tab/tradeinfo` → `/securities/:id/tab/tradeinfo`, and every
 * article of the newsroom is one kind of page whatever it is called.
 */
function kindOf(path: string): string {
  return path
    .replace(/\?.*$/, "")
    .replace(/^\/news\/[^/]+$/, "/news/:slug")
    .replace(/\/\d+(?=\/|$)/g, "/:id");
}

/** A page of the open-data portal. */
export async function fetchMseHtml(path: string): Promise<string> {
  return fetchPage(PORTAL, path);
}

/** A page of the exchange's public site. */
export async function fetchMseSitePage(path: string): Promise<string> {
  return fetchPage(SITE, path, AbortSignal.timeout(TIMEOUT_MS));
}

async function fetchPage(base: string, path: string, signal?: AbortSignal): Promise<string> {
  const kind = `${base}${kindOf(path)}`;
  const refused = refusals.get(kind);
  if (refused && Date.now() < refused.pausedUntil) {
    throw new MseRefusedError(path, null);
  }

  const res = await fetch(`${base}${path}`, {
    headers: { "User-Agent": USER_AGENT },
    cache: "no-store",
    signal,
  });
  if (res.status === 403 || res.status === 429) {
    const count = (refusals.get(kind)?.count ?? 0) + 1;
    refusals.set(kind, {
      count,
      pausedUntil: count >= REFUSALS_BEFORE_PAUSE ? Date.now() + PAUSE_MS : 0,
    });
    throw new MseRefusedError(path, res.status);
  }
  if (!res.ok) {
    throw new Error(`MSE fetch failed: ${path} -> ${res.status}`);
  }
  refusals.delete(kind);
  return res.text();
}

export const __testing = {
  kindOf,
  REFUSALS_BEFORE_PAUSE,
  reset: () => refusals.clear(),
};
