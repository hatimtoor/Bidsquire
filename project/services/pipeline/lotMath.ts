// Pure scoring steps of the lot pipeline: turn Claude's replies and eBay's
// price lists into a match type, a confidence figure, a price range and the
// final result. Ported 1:1 from the n8n code nodes.
import { THRESHOLDS } from './config';
import type {
  Appraisal,
  AppraisalContext,
  CriticResult,
  EbaySearchResponse,
  FinalConfidence,
  ImageMatchOutcome,
  LotResult,
  MatchResult,
  PriceRange,
  RiskLevel,
  SearchQuery,
  TopComp,
} from './types';

const REFERENCE_URL_LIMIT = 6;
const TOP_COMP_LIMIT = 3;
const PARSE_ERROR_CONFIDENCE = 0.3;
export const HUMAN_REVIEW_WARNING =
  'Both AI critic rounds failed — this estimate could not be validated and needs manual research';

/** Parse a JSON object out of a Claude reply that may be wrapped in ``` fences. */
export function parseJsonReply<T>(raw: string): T | null {
  const cleaned = (raw || '').replace(/```json|```/g, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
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

/** Combine the per-comparable image scores into one outcome for the lot. */
export function summarizeImageMatches(scores: number[], hadComparableImages: boolean): ImageMatchOutcome {
  const survivors = scores.filter((s) => s >= THRESHOLDS.imageMatchPass);
  if (survivors.length > 0) {
    return {
      imageMatchAvailable: true,
      imageScore: survivors.reduce((sum, s) => sum + s, 0) / survivors.length,
      survivingCount: survivors.length,
      confidenceNotes: null,
    };
  }
  return {
    imageMatchAvailable: false,
    imageScore: 0,
    survivingCount: 0,
    confidenceNotes: hadComparableImages
      ? `All ${scores.length} eBay comparables failed image verification — different items found. Estimate relies on text/category matching only, treat with low confidence.`
      : 'No eBay comparables with images were found — estimate relies on text/category matching only, treat with low confidence.',
  };
}

interface TextMatchReply {
  textMatchScore?: number;
  textMatchNotes?: string;
}

export function mergeConfidence(image: ImageMatchOutcome, reply: TextMatchReply | null): FinalConfidence {
  const textScore = Number(reply?.textMatchScore ?? PARSE_ERROR_CONFIDENCE) || 0;
  const textNotes = reply ? reply.textMatchNotes || '' : 'parse error';

  if (!image.imageMatchAvailable) {
    return {
      confidenceScore: Math.min(textScore * THRESHOLDS.textOnlyFactor, THRESHOLDS.textOnlyCap),
      confidenceLabel: 'text only — no image comparables survived rejection gate',
      textMatchScore: textScore,
      textMatchNotes: textNotes,
    };
  }
  if (image.imageScore >= THRESHOLDS.bingoScore && textScore >= THRESHOLDS.bingoScore) {
    return {
      confidenceScore: THRESHOLDS.bingoConfidence,
      confidenceLabel: 'bingo — image and text both confirm exact match',
      textMatchScore: textScore,
      textMatchNotes: textNotes,
    };
  }
  return {
    confidenceScore: image.imageScore * THRESHOLDS.imageWeight + textScore * THRESHOLDS.textWeight,
    confidenceLabel: `merged — image ${(image.imageScore * 100).toFixed(0)}%, text ${(textScore * 100).toFixed(0)}%`,
    textMatchScore: textScore,
    textMatchNotes: textNotes,
  };
}

function sortedPrices(response: EbaySearchResponse): number[] {
  return (response.itemSummaries || [])
    .map((i) => parseFloat(i.price?.value || '0'))
    .filter((p) => p > 0)
    .sort((a, b) => a - b);
}

function rangeLabel(prices: number[], emptyLabel: string): string {
  if (prices.length === 0) return emptyLabel;
  return `$${Math.min(...prices).toFixed(0)} – $${Math.max(...prices).toFixed(0)}`;
}

/** Drop low outliers from the "sold" prices and describe the remaining range. */
export function computePriceRange(sold: EbaySearchResponse, active: EbaySearchResponse): PriceRange {
  const rawPrices = sortedPrices(sold);
  const activePrices = sortedPrices(active);

  // Keep the cluster around the median: drop prices far below it (parts,
  // accessories) and far above it (a rare variant or an optimistic seller).
  const median = rawPrices.length > 0 ? rawPrices[Math.floor(rawPrices.length / 2)] : 0;
  const clusterThreshold = median * THRESHOLDS.outlierMedianFraction;
  const clusterCeiling = median * THRESHOLDS.outlierMedianMultiple;
  const inCluster = (p: number) => p >= clusterThreshold && p <= clusterCeiling;
  const trimmedPrices = rawPrices.filter(inCluster);
  const removedPrices = rawPrices.filter((p) => !inCluster(p));

  const trimmedMin = trimmedPrices.length > 0 ? Math.min(...trimmedPrices) : 0;
  const trimmedMax = trimmedPrices.length > 0 ? Math.max(...trimmedPrices) : 0;

  const referenceUrls = (sold.itemSummaries || [])
    .filter((i) => {
      const p = parseFloat(i.price?.value || '0');
      return p >= trimmedMin && p <= trimmedMax;
    })
    .slice(0, REFERENCE_URL_LIMIT)
    .map((i) => ({
      url: i.itemWebUrl || '',
      platform: 'ebay',
      title: i.title || '',
      soldPrice: parseFloat(i.price?.value || '0'),
      condition: i.condition || '',
    }));

  return {
    rawPrices,
    trimmedPrices,
    trimmedMin,
    trimmedMax,
    trimmedMedian: trimmedPrices.length > 0 ? trimmedPrices[Math.floor(trimmedPrices.length / 2)] : 0,
    removedPrices,
    removalReason:
      removedPrices.length > 0
        ? `Removed ${removedPrices.length} prices outside the cluster of $${clusterThreshold.toFixed(2)} to $${clusterCeiling.toFixed(2)}`
        : 'No outliers removed',
    activePrices,
    priceRangeLabel: rangeLabel(trimmedPrices, 'No sold data'),
    activeRangeLabel: rangeLabel(activePrices, 'No active listings'),
    referenceUrls,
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
  if (ctx.imageMatchAvailable === false) {
    warnings.push('No eBay comparables passed photo verification — prices are from similar items, not confirmed matches');
  }
  return warnings;
}

function topComps(ctx: AppraisalContext): TopComp[] {
  return ctx.referenceUrls.slice(0, TOP_COMP_LIMIT).map((r) => ({ title: r.title, price: r.soldPrice, url: r.url }));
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
    topComps: [],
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
