// External data sources the lot pipeline reads: the HiBid scraper, Serper
// (Google search) and the eBay Browse API.
import { HIBID_SCRAPER_BASE, LIMITS, TIMEOUTS } from './config';
import { errorMessage, fetchJson, HttpError, pipelineLog, PipelineOutageError } from './http';
import { mergeListings } from './lotMath';
import type { EbayItemSummary, EbaySearchResponse, ScrapedLot } from './types';

const EBAY_API = 'https://api.ebay.com';
const SERPER_URL = 'https://google.serper.dev/search';
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export interface ScrapedAuctionPage {
  auction_name?: string;
  total_lots?: number;
  next_page?: number | null;
  lots?: Array<{ url?: string; lot_number?: string; title?: string }>;
}

export function scrapeLot(urlMain: string): Promise<ScrapedLot> {
  return fetchJson<ScrapedLot>(
    `${HIBID_SCRAPER_BASE}/api/scrape?url=${encodeURIComponent(urlMain)}`,
    { method: 'GET' },
    { timeoutMs: TIMEOUTS.scrapeLotMs }
  );
}

export function scrapeAuctionPage(auctionUrl: string, page: number): Promise<ScrapedAuctionPage> {
  const query = `url=${encodeURIComponent(auctionUrl)}&page=${page}`;
  return fetchJson<ScrapedAuctionPage>(
    `${HIBID_SCRAPER_BASE}/api/scrape-auction?${query}`,
    { method: 'GET' },
    { timeoutMs: TIMEOUTS.scrapeAuctionMs }
  );
}

/**
 * Google results for "<query> sold price ebay". Search is supporting evidence,
 * so a missing key or a failed call yields no results instead of failing the lot.
 */
export async function searchGoogle(searchQuery: string): Promise<unknown> {
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) {
    pipelineLog.warn('SERPER_API_KEY is not set — continuing without Google results');
    return null;
  }
  try {
    return await fetchJson<unknown>(
      SERPER_URL,
      {
        method: 'POST',
        headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: `${searchQuery} sold price ebay`, gl: 'us', num: 10 }),
      },
      { timeoutMs: TIMEOUTS.apiMs }
    );
  } catch (error) {
    pipelineLog.warn('Serper search failed — continuing without Google results', errorMessage(error));
    return null;
  }
}

let cachedEbayToken: { token: string; expiresAt: number } | null = null;

async function getEbayAppToken(): Promise<string> {
  if (cachedEbayToken && cachedEbayToken.expiresAt > Date.now()) return cachedEbayToken.token;

  const clientId = process.env.EBAY_CLIENT_ID;
  const clientSecret = process.env.EBAY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('EBAY_CLIENT_ID and EBAY_CLIENT_SECRET must be set for the local pipeline');
  }
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: 'https://api.ebay.com/oauth/api_scope',
  });
  const response = await fetchJson<{ access_token: string; expires_in?: number }>(
    `${EBAY_API}/identity/v1/oauth2/token`,
    {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    { timeoutMs: TIMEOUTS.apiMs }
  );
  const lifetimeMs = (response.expires_in || 7200) * 1000;
  cachedEbayToken = { token: response.access_token, expiresAt: Date.now() + lifetimeMs - TOKEN_EXPIRY_MARGIN_MS };
  return response.access_token;
}

function isEbayAuthRejection(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

async function searchEbayOnce(params: Record<string, string>): Promise<EbaySearchResponse> {
  const token = await getEbayAppToken();
  return fetchJson<EbaySearchResponse>(
    `${EBAY_API}/buy/browse/v1/item_summary/search?${new URLSearchParams(params).toString()}`,
    { method: 'GET', headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' } },
    { timeoutMs: TIMEOUTS.apiMs }
  );
}

/**
 * Search eBay. A rejected token is thrown away and replaced once; if eBay
 * still refuses us, that is an outage for every lot, not a fault of this one.
 */
async function searchEbay(params: Record<string, string>): Promise<EbaySearchResponse> {
  try {
    return await searchEbayOnce(params);
  } catch (error) {
    if (!isEbayAuthRejection(error)) throw error;
    cachedEbayToken = null;
  }
  try {
    return await searchEbayOnce(params);
  } catch (error) {
    if (!isEbayAuthRejection(error)) throw error;
    cachedEbayToken = null;
    throw new PipelineOutageError(`eBay rejected our credentials: ${errorMessage(error)}`);
  }
}

/**
 * Current eBay listings that best match the lot. The Browse API has no
 * sold-items search, so every price here is what a seller is asking.
 *
 * The photo phrases find what the item looks like; the title finds exact names
 * and model numbers. The title's shorter fallbacks are only tried when the
 * photos found nothing, because they tend to match unrelated things.
 */
export async function searchEbayComparables(
  titleQueries: string[],
  photoQueries: string[]
): Promise<{ listings: EbaySearchResponse; queryUsed: string }> {
  const photo = await searchUntil(photoQueries, LIMITS.enoughPhotoListings);
  const title = await searchUntil(photo.items.length > 0 ? titleQueries.slice(0, 1) : titleQueries, 1);
  return {
    listings: { itemSummaries: mergeListings([photo.items, title.items], LIMITS.comparableListings) },
    queryUsed: [...photo.used, ...title.used].join(' + '),
  };
}

/** Run the phrases in order until at least `enough` listings are found. */
async function searchUntil(
  queries: string[],
  enough: number
): Promise<{ items: EbayItemSummary[]; used: string[] }> {
  let items: EbayItemSummary[] = [];
  const used: string[] = [];
  for (const query of queries.filter(Boolean)) {
    if (items.length >= enough) break;
    const response = await searchEbay({ q: query, limit: String(LIMITS.ebaySearchResults) });
    items = [...items, ...(response.itemSummaries || [])];
    used.push(query);
  }
  return { items, used };
}
