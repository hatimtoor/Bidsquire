// The lot pipeline: value one HiBid lot, as plain function calls. Scrape it,
// look for an exact match, describe its photos, compare it with current eBay
// listings, then appraise it and have a critic check the estimate.
import { itemDbService } from '@/services/itemDb';
import { askClaude, isClaudeBadRequest } from './claude';
import { EFFORT, MODELS } from './config';
import { errorMessage, pipelineLog } from './http';
import { loadLotImagesForVision, rehostLotImages, type VisionImage } from './images';
import { getExclusionSettings, markItemExcluded, writeLotResult } from './itemWrites';
import {
  APPRAISAL_PARSE_ERROR,
  buildHumanReviewResult,
  buildPassedResult,
  closestReferences,
  computePriceRange,
  criticParseError,
  deriveConfidence,
  deriveMatchResult,
  parseJsonReply,
  type TextMatchReply,
} from './lotMath';
import {
  applyExclusionFilter,
  buildSearchQuery,
  ebayQueryCandidates,
  normalizeScrapedLot,
  parsePhotoAnalysis,
  parseSerperResults,
} from './lotText';
import {
  appraiserPrompt,
  appraiserRetryPrompt,
  criticPrompt,
  exactMatchPrompt,
  finalCriticPrompt,
  imageAnalysisPrompt,
  listingMatchPrompt,
} from './prompts';
import { scrapeLot, searchEbayComparables, searchGoogle } from './sources';
import type {
  Appraisal,
  AppraisalContext,
  CriticResult,
  ForgeryInfo,
  LotJobInput,
  LotOutcome,
  LotResult,
  MatchResult,
  NormalizedLot,
  RiskLevel,
} from './types';

const NO_IMAGE_ANALYSIS = 'No image analysis available';
const RISK_LEVELS: RiskLevel[] = ['none', 'low', 'medium', 'high'];

function asRiskLevel(value: string | undefined): RiskLevel {
  return RISK_LEVELS.includes(value as RiskLevel) ? (value as RiskLevel) : 'none';
}

async function loadForgeryInfo(lot: NormalizedLot): Promise<ForgeryInfo> {
  const forgery = await itemDbService.checkForgeryRisk(lot.title, lot.category);
  return {
    forgeryRiskLevel: forgery.forgery_risk_level || 'none',
    forgeryNotes: forgery.notes || null,
    authenticValueNotes: forgery.authentic_value_notes || null,
    replicaValueNotes: forgery.replica_value_notes || null,
  };
}

/** Record the lot in item_db and open its match record. */
async function recordMatch(
  input: LotJobInput,
  lot: NormalizedLot,
  match: MatchResult,
  searchQuery: string
): Promise<{ itemDbItemId: string; matchId: string }> {
  const item = await itemDbService.upsertItem({
    title: lot.title,
    category: lot.category,
    description: lot.description,
    brand: match.brand || undefined,
    makersMarks: match.makersMarks || undefined,
    isExactMatchable: match.isExactMatchable,
    fakeRiskLevel: match.fakeRiskLevel,
    fakeRiskNotes: match.fakeRiskNotes || undefined,
  });
  const matchRow = await itemDbService.createMatch({
    bidsquireItemId: input.itemId,
    bidsquireAdminId: input.adminId,
    itemDbItemId: item.id,
    matchType: match.matchType,
    confidenceScore: match.confidenceScore,
    matchMethod: 'claude_google_search',
    matchNotes: match.matchNotes,
    searchQueryUsed: searchQuery,
  });
  return { itemDbItemId: item.id, matchId: matchRow.id };
}

async function analyzeLotImages(title: string, lotImages: VisionImage[]): Promise<string> {
  if (lotImages.length === 0) return NO_IMAGE_ANALYSIS;
  try {
    const reply = await askClaude({
      model: MODELS.imageAnalysis,
      effort: EFFORT.imageAnalysis,
      prompt: imageAnalysisPrompt(title),
      imageSets: [{ images: lotImages }],
    });
    return reply || NO_IMAGE_ANALYSIS;
  } catch (error) {
    if (!isClaudeBadRequest(error)) throw error;
    pipelineLog.warn('image analysis skipped', errorMessage(error));
    return NO_IMAGE_ANALYSIS;
  }
}

async function askForJson<T>(prompt: string): Promise<T | null> {
  return parseJsonReply<T>(await askClaude({ model: MODELS.text, prompt }));
}

/**
 * Appraise the lot, have a critic check it, and retry once with the critic's
 * feedback. A second rejection sends the lot to human review.
 */
async function appraiseWithCritic(ctx: AppraisalContext, matchId: string): Promise<LotResult> {
  const first = (await askForJson<Appraisal>(appraiserPrompt(ctx))) || APPRAISAL_PARSE_ERROR;
  await itemDbService.saveAppraiserResult(matchId, 1, {
    estimateMin: Number(first.estimateMin) || 0,
    estimateMax: Number(first.estimateMax) || 0,
    description: first.description || '',
    fakeRisk: asRiskLevel(first.fakeRisk),
    fakeNotes: first.fakeNotes || '',
    rawOutput: first,
  });

  const firstCritic = (await askForJson<CriticResult>(criticPrompt(ctx, first))) || criticParseError(1);
  await saveCritic(matchId, 1, firstCritic);
  if (firstCritic.passed === true) {
    const result = buildPassedResult(ctx, first, firstCritic, 1);
    await finalize(matchId, ctx, result);
    return result;
  }

  const second =
    (await askForJson<Appraisal>(appraiserRetryPrompt(ctx, first, firstCritic))) ||
    ({ estimateMin: 0, estimateMax: 0, description: 'Parse error on attempt 2', fakeRisk: 'none' } as Appraisal);
  await itemDbService.saveAppraiserResult(matchId, 2, {
    estimateMin: Number(second.estimateMin) || 0,
    estimateMax: Number(second.estimateMax) || 0,
    description: second.description || '',
    fakeRisk: asRiskLevel(second.fakeRisk),
    rawOutput: second,
  });

  const secondCritic =
    (await askForJson<CriticResult>(finalCriticPrompt(ctx, second, firstCritic))) || criticParseError(2);
  await saveCritic(matchId, 2, secondCritic);
  if (secondCritic.passed === true) {
    const result = buildPassedResult(ctx, second, secondCritic, 2);
    await finalize(matchId, ctx, result);
    return result;
  }

  await itemDbService.flagForHumanReview(matchId);
  return buildHumanReviewResult(ctx, second, secondCritic);
}

function saveCritic(matchId: string, round: 1 | 2, critic: CriticResult): Promise<void> {
  return itemDbService.saveCriticResult(matchId, round, {
    passed: critic.passed === true,
    score: Number(critic.score) || 0,
    failureReason: critic.failureReason || '',
    verdict: critic.verdict,
    verdictNotes: critic.verdictNotes || '',
    rawOutput: critic,
  });
}

function finalize(matchId: string, ctx: AppraisalContext, result: LotResult): Promise<void> {
  return itemDbService.finalizeMatch(matchId, {
    estimateMin: result.estimateMin,
    estimateMax: result.estimateMax,
    description: result.description,
    fakeRisk: result.fakeRisk,
    referenceUrls: ctx.referenceUrls.map((r) => r.url),
  });
}

/** Run one lot from scrape to stored valuation. Throws if a step cannot finish. */
export async function runLotPipeline(input: LotJobInput): Promise<LotOutcome> {
  const lot = normalizeScrapedLot(await scrapeLot(input.urlMain));
  if (!lot.title) throw new Error('Scraper returned no title for this lot');

  const exclusion = applyExclusionFilter(lot, await getExclusionSettings(input.adminId));
  if (exclusion.excluded) {
    await markItemExcluded(input.itemId, input.adminId, exclusion.exclusionReason);
    return { kind: 'excluded', reason: exclusion.exclusionReason };
  }

  const forgery = await loadForgeryInfo(lot);
  const query = buildSearchQuery(lot);
  const { googleResultsText } = parseSerperResults((await searchGoogle(query.searchQuery)) as never);

  const match = deriveMatchResult(
    await askForJson(exactMatchPrompt(lot, query.searchQuery, googleResultsText)),
    query
  );
  const { itemDbItemId, matchId } = await recordMatch(input, lot, match, query.searchQuery);

  const downloaded = await rehostLotImages(itemDbItemId, lot.images);
  const lotImages = await loadLotImagesForVision(itemDbItemId, downloaded);

  const { description: imageAnalysis, queries: photoQueries } = parsePhotoAnalysis(
    await analyzeLotImages(lot.title, lotImages)
  );

  const { listings, queryUsed: ebayQuery } = await searchEbayComparables(
    ebayQueryCandidates(query.searchQuery),
    photoQueries
  );
  const prices = computePriceRange(listings);
  const listingMatch = await askForJson<TextMatchReply>(listingMatchPrompt(lot, imageAnalysis, prices.listingsText));
  const confidence = deriveConfidence(listingMatch, prices.trimmedPrices.length);
  const referenceUrls = closestReferences(prices.referenceUrls, listingMatch);

  // These are asking prices; item_db's "trimmed sold" columns are the only
  // place it keeps a cleaned range, so the raw list records what they are.
  await itemDbService.savePriceHistory({
    itemDbItemId,
    rawSoldPrices: [],
    rawListedPrices: prices.rawPrices,
    trimmedSoldPrices: prices.trimmedPrices,
    trimmedMin: prices.trimmedMin,
    trimmedMax: prices.trimmedMax,
    trimmedMedian: prices.trimmedMedian,
    removedPrices: prices.removedPrices,
    removalReason: prices.removalReason,
    searchQueryUsed: ebayQuery,
  });
  if (referenceUrls.length > 0) {
    await itemDbService.saveReferenceUrls(itemDbItemId, referenceUrls);
  }

  const ctx: AppraisalContext = {
    ...lot,
    ...forgery,
    ...match,
    ...prices,
    referenceUrls,
    confidenceScore: confidence.confidenceScore,
    confidenceLabel: confidence.confidenceLabel,
    imageAnalysis,
  };

  const result = await appraiseWithCritic(ctx, matchId);
  await writeLotResult(input, lot, result);
  return { kind: 'completed', needsHumanReview: result.needsHumanReview, verdict: result.criticVerdict };
}
