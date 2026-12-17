// Pure scoring steps of the lot pipeline: turn Claude's replies and eBay's
// price lists into a match type, a confidence figure, a price range and the
// final result.
import { THRESHOLDS } from './config';
import type {
  Appraisal,
  AppraisalContext,
  CriticResult,
  EbayItemSummary,
  EbaySearchResponse,
  FinalConfidence,
  LotResult,
  MatchResult,
  PriceRange,
  ReferenceUrl,
  RiskLevel,
  SearchQuery,
  TopComp,
} from './types';

const REFERENCE_URL_LIMIT = 6;
const TOP_COMP_LIMIT = 3;
const PARSE_ERROR_CONFIDENCE = 0.3;
export const HUMAN_REVIEW_WARNING =
  'Both AI critic rounds failed — this estimate could not be validated and needs manual research';

export const ASKING_PRICE_WARNING = 'Comps are current eBay asking prices for similar items, not confirmed sales';

function parseObject<T>(text: string): T | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/**
 * Parse a JSON object out of a Claude reply that may be wrapped in ``` fences
 * or a sentence. If that fails, escape inch marks such as 12" that were left
 * bare inside a string: a quote after a digit that does not end the string.
 */
export function parseJsonReply<T>(raw: string): T | null {
  const text = raw || '';
  const objectText = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  if (!objectText) return null;
  return parseObject<T>(objectText) || parseObject<T>(objectText.replace(/(\d)"(?!\s*[,:}\]])/g, '$1\\"'));
}

interface ExactMatchReply {
  exactMatchFound?: boolean;
  confidenceScore?: number;
  matchReason?: string;
  brand?: string | null;
  manufacturer?: string | null;
  makersMarks?: string | null;
  isExactMatchable?: boolean;
  fakeRiskLevel?: RiskLevel;
  fakeRiskNotes?: string | null;
}

export function deriveMatchResult(reply: ExactMatchReply | null, query: SearchQuery): MatchResult {
  const data: ExactMatchReply = reply || {
    exactMatchFound: false,
    confidenceScore: PARSE_ERROR_CONFIDENCE,
    matchReason: 'parse error',
    fakeRiskLevel: query.fakeRisk,
  };
  const score = Number(data.confidenceScore) || 0;
  const matchType =
    data.exactMatchFound && score >= THRESHOLDS.exactMatchConfidence
      ? 'exact'
      : score >= THRESHOLDS.categoryMatchConfidence
        ? 'category'
        : 'none';
  return {
    matchType,
    confidenceScore: score || PARSE_ERROR_CONFIDENCE,
    matchNotes: data.matchReason || '',
    brand: data.brand || null,
    manufacturer: data.manufacturer || null,
    makersMarks: data.makersMarks || null,
    isExactMatchable: data.isExactMatchable !== false,
    fakeRiskLevel: data.fakeRiskLevel || query.fakeRisk || 'none',
    fakeRiskNotes: data.fakeRiskNotes || null,
  };
}

export interface TextMatchReply {
  textMatchScore?: number;
  textMatchNotes?: string;
  /** Numbers of the closest listings, best first, as shown in the prompt. */
  closestListings?: number[];
}

/**
 * The listings to keep as links: the ones Claude picked as closest, then the
 * rest in eBay's order. Numbers that do not match a listing are ignored.
 */
export function closestReferences(references: ReferenceUrl[], reply: TextMatchReply | null): ReferenceUrl[] {
  const picked = Array.isArray(reply?.closestListings) ? reply.closestListings : [];
  const closest = picked.map((n) => references[Number(n) - 1]).filter(Boolean);
  return Array.from(new Set([...closest, ...references])).slice(0, REFERENCE_URL_LIMIT);
}

/**
 * Confidence is how closely the eBay listings match the lot, capped because the
 * prices are asking prices and nothing confirms an identical item. With no
 * listings there is no market data, so the score is zero whatever the reply.
 */
export function deriveConfidence(reply: TextMatchReply | null, listingCount: number): FinalConfidence {
  if (listingCount === 0) {
    return {
      confidenceScore: 0,
      confidenceLabel: 'no eBay listings found — no market data',
      textMatchScore: 0,
      textMatchNotes: 'no eBay listings to compare',
    };
  }
  const textScore = Math.max(0, Number(reply?.textMatchScore ?? PARSE_ERROR_CONFIDENCE) || 0);
  return {
    confidenceScore: Math.min(textScore, THRESHOLDS.confidenceCap),
    confidenceLabel: 'how closely the eBay listings match this item; asking prices only',
    textMatchScore: textScore,
    textMatchNotes: reply ? reply.textMatchNotes || '' : 'parse error',
  };
}

/**
 * Take listings from each list in turn, best matches first, skipping repeats.
 * The listing URL includes the search phrase, so repeats are found by item id.
 */
export function mergeListings(lists: EbayItemSummary[][], limit: number): EbayItemSummary[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const inTurn = Array.from({ length: longest }, (_, i) => lists.flatMap((list) => list.slice(i, i + 1))).flat();
  const seen = new Set<string>();
  return inTurn
    .filter((item) => {
      const key = item.itemId || item.itemWebUrl || '';
      if (key && seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

function listingPrice(item: EbayItemSummary): number {
  return parseFloat(item.price?.value || '0') || 0;
}

/** The listing's link without search tracking, keeping `var`: it selects the variation that was priced. */
function listingLink(itemWebUrl: string): string {
  const [page] = itemWebUrl.split('?');
  const variation = itemWebUrl.match(/[?&]var=(\d+)/)?.[1];
  return variation ? `${page}?var=${variation}` : page;
}

/** Median of an ascending list; 0 when it is empty. */
function medianOf(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function rangeLabel(prices: number[], emptyLabel: string): string {
  if (prices.length === 0) return emptyLabel;
  return `$${Math.min(...prices).toFixed(0)} – $${Math.max(...prices).toFixed(0)}`;
}

/** Describe the asking prices of current eBay listings, without extreme outliers. */
export function computePriceRange(listings: EbaySearchResponse): PriceRange {
  const priced = (listings.itemSummaries || []).filter((item) => listingPrice(item) > 0);
  const rawPrices = priced.map(listingPrice).sort((a, b) => a - b);

  // Drop only prices far from the median: spare parts at the bottom, a rare
  // variant at the top. Cheap but genuine listings must stay, because asking
  // prices already run above what items sell for.
  const median = medianOf(rawPrices);
  const clusterThreshold = median * THRESHOLDS.outlierMedianFraction;
  const clusterCeiling = median * THRESHOLDS.outlierMedianMultiple;
  const inCluster = (p: number) => p >= clusterThreshold && p <= clusterCeiling;
  const trimmedPrices = rawPrices.filter(inCluster);
  const removedPrices = rawPrices.filter((p) => !inCluster(p));

  const trimmedMin = trimmedPrices.length > 0 ? Math.min(...trimmedPrices) : 0;
  const trimmedMax = trimmedPrices.length > 0 ? Math.max(...trimmedPrices) : 0;

  const keptListings = priced.filter((item) => inCluster(listingPrice(item)));
  const listingsText = keptListings
    .map(
      (item, i) =>
        `${i + 1}. $${listingPrice(item).toFixed(2)} — ${item.title || 'Untitled'}${item.condition ? ` (${item.condition})` : ''}`
    )
    .join('\n');
  const referenceUrls = keptListings.map((i) => ({
    url: listingLink(i.itemWebUrl || ''),
    platform: 'ebay',
    title: i.title || '',
    soldPrice: listingPrice(i),
    condition: i.condition || '',
  }));

  return {
    rawPrices,
    trimmedPrices,
    trimmedMin,
    trimmedMax,
    trimmedMedian: medianOf(trimmedPrices),
    removedPrices,
    removalReason:
      removedPrices.length > 0
        ? `Removed ${removedPrices.length} prices outside the cluster of $${clusterThreshold.toFixed(2)} to $${clusterCeiling.toFixed(2)}`
        : 'No outliers removed',
    priceRangeLabel: rangeLabel(trimmedPrices, 'No eBay listings found'),
    referenceUrls,
    listingsText: listingsText || 'None found',
  };
}

export const APPRAISAL_PARSE_ERROR: Appraisal = {
  estimateMin: 0,
  estimateMax: 0,
  description: 'Parse error',
  fakeRisk: 'none',
  confidenceLevel: 'low',
  confidenceReason: 'Failed to parse AI response',
};

export function criticParseError(round: 1 | 2): CriticResult {
  const message = round === 1 ? 'Failed to parse critic response' : 'Failed to parse critic 2 response';
  return {
    verdict: 'D',
    verdictNotes: message,
    passed: false,
    score: 0,
    failureReason: message,
    suggestions: round === 1 ? 'Retry with broader search' : null,
  };
}

function buildWarnings(ctx: AppraisalContext): string[] {
  const warnings: string[] = [];
  if (ctx.forgeryRiskLevel === 'high' || ctx.forgeryRiskLevel === 'medium') {
    warnings.push(
      `Forgery risk (${ctx.forgeryRiskLevel}): ${ctx.forgeryNotes || 'known forgery history for this item type'}`
    );
  }
  if (ctx.fakeRiskLevel === 'high') {
    warnings.push(`Authenticity concern: ${ctx.fakeRiskNotes || 'high fake risk flagged during research'}`);
  }
  const confidence = ctx.confidenceScore || 0;
  if (confidence < THRESHOLDS.lowConfidenceWarning) {
    warnings.push(
      `Low match confidence (${(confidence * 100).toFixed(0)}%) — estimate is a category-level approximation, not based on verified identical items`
    );
  }
  warnings.push(ASKING_PRICE_WARNING);
  return warnings;
}

function topComps(ctx: AppraisalContext): TopComp[] {
  return ctx.referenceUrls.slice(0, TOP_COMP_LIMIT).map((r) => ({
    title: r.title,
    price: r.soldPrice,
    priceType: 'asking',
    url: r.url,
  }));
}

/** Result for a lot whose appraisal passed a critic round. */
export function buildPassedResult(
  ctx: AppraisalContext,
  appraisal: Appraisal,
  critic: CriticResult,
  attempt: 1 | 2
): LotResult {
  const estimateMin = Number(appraisal.estimateMin) || 0;
  const estimateMax = Number(appraisal.estimateMax) || 0;
  const description = appraisal.description || '';
  return {
    estimateMin,
    estimateMax,
    description,
    fakeRisk: appraisal.fakeRisk || 'none',
    criticVerdict: critic.verdict || (attempt === 1 ? 'B' : 'C'),
    criticNotes: critic.verdictNotes || '',
    topComps: topComps(ctx),
    warnings: buildWarnings(ctx),
    confidenceScore: ctx.confidenceScore || 0,
    matchType: ctx.matchType,
    needsHumanReview: false,
    aiResponse: `${description} | Estimate: $${estimateMin} – $${estimateMax} | Match: ${ctx.matchType} (${ctx.confidenceScore})`,
  };
}

/** Result for a lot both critic rounds rejected: verdict D, flagged for a person. */
export function buildHumanReviewResult(ctx: AppraisalContext, appraisal: Appraisal, critic: CriticResult): LotResult {
  const failureReason = critic.failureReason || '';
  const description = appraisal.description || '';
  return {
    estimateMin: Number(appraisal.estimateMin) || 0,
    estimateMax: Number(appraisal.estimateMax) || 0,
    description,
    fakeRisk: appraisal.fakeRisk || 'none',
    criticVerdict: 'D',
    criticNotes: failureReason,
    topComps: topComps(ctx),
    warnings: [HUMAN_REVIEW_WARNING],
    confidenceScore: ctx.confidenceScore || 0,
    matchType: ctx.matchType,
    needsHumanReview: true,
    aiResponse: `${description} | FAILED CRITIC REVIEW: ${failureReason}`,
  };
}

export function formatEstimate(result: Pick<LotResult, 'estimateMin' | 'estimateMax'>): string {
  return `$${result.estimateMin} – $${result.estimateMax}`;
}
