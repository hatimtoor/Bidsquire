// Pure text steps of the lot pipeline: clean the scraped title, pick a
// category, apply the org's exclusion filter, and build the search query.
// Ported 1:1 from the n8n code nodes so results stay the same.
import type {
  ExclusionResult,
  ExclusionSettings,
  NormalizedLot,
  RiskLevel,
  ScrapedLot,
  SearchQuery,
  SearchSnippet,
} from './types';

const CATEGORY_RULES: Array<{ category: string; pattern: RegExp }> = [
  {
    category: 'Coins & Currency',
    pattern:
      /\b(morgan|peace)\s+(silver\s+)?dollar\b|\bsilver\s+dollar\b|\bgold\s+coin\b|\bsilver\s+coin\b|\bcoins?\b|\bcents?\b|\bdimes?\b|\bquarters?\b|\bhalf\s+dollar\b|\bbullion\b|\bnumismatic\b|\b(pcgs|ngc|anacs)\b|\bmint\s+state\b|\bproof\s+set\b/,
  },
  { category: 'Watches', pattern: /\bwatch(es)?\b|\bwristwatch\b|\brolex\b|\bomega\b|\bbreitling\b|\bseiko\b|\bcartier\b/ },
  {
    category: 'Jewelry',
    pattern: /\brings?\b|\bnecklaces?\b|\bbracelets?\b|\bbangles?\b|\bearrings?\b|\bjewelry\b|\bdiamonds?\b|\bpendants?\b|\bbrooch(es)?\b/,
  },
  {
    category: 'Art',
    pattern: /\bpaintings?\b|\blithographs?\b|\bwatercolors?\b|\bcanvas\b|\bdrawings?\b|\bart(work)?\b|\bsculptures?\b|\betchings?\b/,
  },
  {
    category: 'Furniture',
    pattern:
      /\b(dresser|armoire|hutch|couch|sofa|recliner|cabinet|nightstand|bookcase|credenza|ottoman)s?\b|\bdining\s+(table|set)\b|\bcoffee\s+table\b/,
  },
  { category: 'Toys', pattern: /\btoys?\b|\bdolls?\b|\blego\b|\bfigurines?\b|\baction\s+figures?\b|\bbuilding\s+blocks?\b|\bplush\b/ },
  { category: 'Paper & Ephemera', pattern: /\bbooks?\b|\bmagazines?\b|\bposters?\b|\bphotographs?\b|\bpostcards?\b|\bcomics?\b/ },
  { category: 'Firearms', pattern: /\b(gun|rifle|pistol|shotgun|firearm|revolver)s?\b|\bammunition\b|\bammo\b/ },
  { category: 'Tools', pattern: /\btools?\b|\bwrench(es)?\b|\bsaws?\b|\bdrills?\b|\bcalipers?\b|\bsocket\s+set\b/ },
];
const DEFAULT_CATEGORY = 'Collectibles';

/** Strip "Lot # : 49901d -" style prefixes from a scraped HiBid title. */
export function cleanLotTitle(rawTitle: string): string {
  return rawTitle
    .replace(/^lot\s*#?\s*:?\s*\d+[a-z]*\s*-?\s*/gi, '')
    .replace(/^#\s*:?\s*\d+[a-z]*\s*-?\s*/gi, '')
    .replace(/^[a-z]\s*-\s*/i, '')
    .trim();
}

export function deriveCategory(title: string): string {
  const titleLower = title.toLowerCase();
  const rule = CATEGORY_RULES.find((r) => r.pattern.test(titleLower));
  return rule ? rule.category : DEFAULT_CATEGORY;
}

export function normalizeScrapedLot(scraped: ScrapedLot): NormalizedLot {
  const title = cleanLotTitle(scraped.title || scraped.item_name || '');
  const images = Array.isArray(scraped.images)
    ? scraped.images.filter((u): u is string => typeof u === 'string' && u.length > 0)
    : [];
  return {
    title,
    lotNumber: scraped.lot_number || '',
    description: title,
    category: deriveCategory(title),
    auctionName: scraped.auction_name || '',
    images,
    mainImageUrl: scraped.main_image_url || images[0] || '',
  };
}

interface ExclusionBucket {
  /** Org setting that switches the bucket on; null means always excluded. */
  setting: keyof ExclusionSettings | null;
  label: string;
  keywords: string[];
}

const EXCLUSION_BUCKETS: ExclusionBucket[] = [
  {
    setting: 'exclude_furniture',
    label: 'furniture',
    keywords: ['dresser', 'armoire', 'hutch', 'couch', 'sofa', 'loveseat', 'recliner',
      'bed frame', 'headboard', 'nightstand', 'wardrobe', 'credenza', 'sideboard',
      'dining table', 'dining set', 'coffee table', 'end table', 'bookcase', 'bookshelf',
      'china cabinet', 'curio cabinet', 'pool table', 'piano', 'desk', 'ottoman', 'futon',
      'sectional', 'entertainment center', 'chest of drawers', 'vanity'],
  },
  {
    setting: 'exclude_appliances',
    label: 'appliances',
    keywords: ['refrigerator', 'fridge', 'freezer', 'washer', 'dryer', 'washing machine',
      'dishwasher', 'stove', 'oven', 'range', 'microwave', 'air conditioner', 'water heater',
      'furnace', 'deep freeze', 'chest freezer'],
  },
  {
    setting: 'exclude_coins',
    label: 'coins & collectibles',
    keywords: ['coin', 'morgan dollar', 'peace dollar', 'silver dollar', 'silver eagle',
      'gold eagle', 'nickel', 'dime', 'quarter', 'half dollar', 'penny', 'cent',
      'mint state', 'pcgs', 'ngc', 'proof set', 'mint set', 'bullion', 'numismatic'],
  },
  {
    setting: 'exclude_firearms',
    label: 'firearms',
    keywords: ['rifle', 'pistol', 'shotgun', 'handgun', 'revolver', 'firearm', 'ammunition',
      'ammo', 'gun ', ' gun', 'carbine', 'muzzleloader'],
  },
  {
    setting: 'exclude_vehicles',
    label: 'vehicles',
    keywords: ['sedan', 'pickup truck', 'suv', 'motorcycle', 'atv', 'utv', 'boat', 'trailer',
      'camper', 'rv ', 'golf cart', 'tractor', 'mileage', 'vin ', 'odometer', 'title in hand'],
  },
  {
    setting: null,
    label: 'real estate',
    keywords: ['real estate', 'acres', 'acreage', 'parcel', 'land lot', 'property located',
      'sq ft home', 'bedroom home', 'commercial building', 'vacant land', 'deed'],
  },
];

export function applyExclusionFilter(
  lot: Pick<NormalizedLot, 'title' | 'description'>,
  settings: ExclusionSettings
): ExclusionResult {
  const text = `${lot.title || ''} ${lot.description || ''}`.toLowerCase();
  for (const bucket of EXCLUSION_BUCKETS) {
    const active = bucket.setting === null || settings[bucket.setting] === true;
    if (!active) continue;
    const hit = bucket.keywords.find((kw) => text.includes(kw));
    if (hit) {
      return { excluded: true, exclusionReason: `${bucket.label} (matched: "${hit.trim()}")` };
    }
  }
  return { excluded: false, exclusionReason: '' };
}

const NOT_EXACT_KEYWORDS = ['original', 'signed', 'oil painting', 'watercolor', 'hand made', 'one of a kind', 'unique'];
const HIGH_FAKE_RISK_KEYWORDS = ['rolex', 'gucci', 'louis vuitton', 'chanel', 'cartier', 'prada', 'hermes', 'breitling', 'omega watch'];
const DESCRIPTION_QUERY_CHARS = 80;
/** A leftover lot number or count, but not a year (1939, 1950s), 20th or a size (39", 8 in). */
const LEADING_LOT_NUMBER = /^(?!(?:1[5-9]|20)\d\ds?\b)(?!\d+(?:st|nd|rd|th)\b)(?!\d[\d.x/]*\s*(?:["'”]|in\b|inch|ft\b|cm\b))\d+\w*\s*-?\s*/i;

export function buildSearchQuery(lot: Pick<NormalizedLot, 'title' | 'description'>): SearchQuery {
  const title = lot.title || '';
  const description = lot.description || '';
  const cleaned = title
    .replace(/lot\s*#?\s*:?\s*\d+\w*\s*-?\s*/gi, '')
    .replace(/#\s*:?\s*\d+\w*\s*-?\s*/gi, '')
    .replace(LEADING_LOT_NUMBER, '')
    .replace(/^[\s\-_#:,\.]*[a-zA-Z]?\s*[\-_#:,\.]+\s*/i, '')
    .replace(/\b(circa|approx|vintage|antique|estate|lot)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const haystack = (title + description).toLowerCase();
  const fakeRisk: RiskLevel = HIGH_FAKE_RISK_KEYWORDS.some((k) => haystack.includes(k)) ? 'high' : 'none';
  return {
    searchQuery: cleaned || description.substring(0, DESCRIPTION_QUERY_CHARS),
    isExactMatchable: !NOT_EXACT_KEYWORDS.some((k) => haystack.includes(k)),
    fakeRisk,
  };
}

const QUERY_FILLER_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'with', 'has', 'have', 'at', 'in', 'on', 'for', 'to', 'is', 'as',
  'new', 'old', 'used', 'nice', 'lot', 'lots', 'group', 'box', 'bag', 'set', 'pair', 'misc', 'assorted',
  'large', 'small', 'big', 'little', 'top', 'chip', 'empty', 'see', 'pics', 'photos', 'item', 'items',
]);
const FALLBACK_QUERY_WORDS = [5, 3, 2];

/**
 * Phrases to try on eBay, most specific first: the full search query, then
 * shorter versions made of its first few meaningful words (punctuation, filler
 * words and bare numbers removed). Used when the full title finds nothing.
 */
export function ebayQueryCandidates(searchQuery: string): string[] {
  const words = searchQuery
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !QUERY_FILLER_WORDS.has(word) && !/^\d+$/.test(word));
  const candidates = [searchQuery.trim()];
  for (const count of FALLBACK_QUERY_WORDS) {
    const shorter = words.slice(0, count).join(' ');
    if (shorter && !candidates.includes(shorter) && words.length >= count) candidates.push(shorter);
  }
  return candidates.filter(Boolean);
}

/**
 * Split the photo step's reply into the description and the eBay phrases it
 * ends with ("SEARCH 1: ..."). A reply without phrases yields an empty list.
 */
export function parsePhotoAnalysis(reply: string): { description: string; queries: string[] } {
  const searchLine = /^[^\w\n]*SEARCH[ \t]*[12][^\w\n:]*:(.*)$/gim;
  const queries = Array.from(reply.matchAll(searchLine), (m) => m[1].replace(/["*]/g, '').trim()).filter(Boolean);
  return { description: reply.replace(searchLine, '').trim(), queries };
}

interface SerperResponse {
  organic?: Array<{ link?: string; title?: string; snippet?: string }>;
  shopping?: Array<{ link?: string; title?: string; price?: string }>;
  peopleAlsoAsk?: Array<{ link?: string; question?: string; snippet?: string }>;
}

/** Flatten Serper's organic, shopping and "people also ask" hits into one list. */
export function parseSerperResults(serper: SerperResponse | null | undefined): {
  results: SearchSnippet[];
  googleResultsText: string;
} {
  const data = serper || {};
  const organic = (data.organic || []).slice(0, 5).map((i) => ({
    url: i.link || '',
    title: i.title || '',
    snippet: i.snippet || '',
  }));
  const shopping = (data.shopping || []).slice(0, 3).map((i) => ({
    url: i.link || '',
    title: i.title || '',
    snippet: `Price: ${i.price || 'unknown'}`,
  }));
  const peopleAlsoAsk = (data.peopleAlsoAsk || []).slice(0, 3).map((i) => ({
    url: i.link || '',
    title: i.question || '',
    snippet: i.snippet || '',
  }));
  const results = [...organic, ...shopping, ...peopleAlsoAsk];
  return {
    results,
    googleResultsText: results.map((r) => `${r.title}: ${r.snippet} (${r.url})`).join('\n'),
  };
}
