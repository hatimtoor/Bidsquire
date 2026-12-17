// Prompt text for every Claude step. eBay gives us current listings only, so
// every price shown to the model is labelled as an asking price.
import type { Appraisal, AppraisalContext, CriticResult, NormalizedLot } from './types';

const ESTIMATE_RULES =
  "IMPORTANT: If matchType is 'none' or confidence below 0.5, widen the estimate range and note it is a general category estimate. If fakeRisk is high, communicate this clearly in the description and lower the estimate. If forgeryRiskLevel is high or medium, provide TWO estimates — one assuming authentic, one assuming replica — and communicate the distinction clearly in the description.";

type LotText = Pick<NormalizedLot, 'title' | 'description' | 'category'>;

export function exactMatchPrompt(lot: LotText, searchQuery: string, googleResultsText: string): string {
  return `You are an auction research assistant. Based on the item details and search results below, determine if this is an exact matchable item.

ITEM TITLE: ${lot.title}
DESCRIPTION: ${lot.description}
CATEGORY: ${lot.category}

GOOGLE SEARCH RESULTS FOR "${searchQuery}":
${googleResultsText}

Return ONLY a valid JSON object, no markdown, no explanation:
{
  "exactMatchFound": true or false,
  "confidenceScore": 0.0 to 1.0,
  "matchReason": "one sentence why this is or isn't an exact match",
  "brand": "brand name or null",
  "manufacturer": "manufacturer or null",
  "makersMarks": "description of any marks/stamps/signatures or null",
  "isExactMatchable": true or false,
  "fakeRiskLevel": "none|low|medium|high",
  "fakeRiskNotes": "reason for fake risk level or null",
  "topResultUrls": ["url1", "url2", "url3"]
}`;
}

export function listingMatchPrompt(lot: LotText, imageAnalysis: string, listingsText: string): string {
  return `Judge how useful these current eBay listings are for pricing this auction item.

AUCTION ITEM:
Title: ${lot.title}
Description: ${lot.description}
Category: ${lot.category}
What its photos show: ${imageAnalysis}

EBAY LISTINGS:
${listingsText}

Score the closest few listings, not the whole list:
0.9 to 1.0 = the same maker and model, or the same identifiable item
0.6 to 0.8 = same type, style, size and period, so prices are comparable
0.3 to 0.5 = same general category only
0.0 to 0.2 = different items, or no listings

Return ONLY a valid JSON object, no markdown:
{
  "textMatchScore": 0.0 to 1.0,
  "textMatchNotes": "brief explanation naming the closest listings",
  "closestListings": [numbers of the 3 closest listings, best first]
}`;
}

export function imageAnalysisPrompt(title: string): string {
  return `You are a professional auction appraiser. Analyze these item images and describe:
1. Physical condition (excellent/good/fair/poor)
2. Any visible damage, wear, or restoration
3. Any visible makers marks, signatures, labels, or identifying features
4. Material composition if identifiable
5. Approximate age indicators

Item context: ${title}

Be specific and factual. This analysis will be used for pricing. Use at most 150 words of plain text, no headings.

Then add two final lines with eBay search phrases for finding the same item or the closest comparable ones. Base them on what the photos actually show (maker, model, pattern, style, material, type, size), using the item context only where the photos support it. Name a maker only if a mark, label or unmistakable design supports it. If the lot holds several items, describe the lot as a seller would.
SEARCH 1: 4 to 7 words, specific
SEARCH 2: 2 to 4 words, broader`;
}

const CLOSEST_LISTINGS_SHOWN = 3;

/** The listings the matching step picked as closest; the customer sees links to the same ones. */
function closestListingLines(ctx: AppraisalContext): string {
  const closest = ctx.referenceUrls.slice(0, CLOSEST_LISTINGS_SHOWN);
  if (closest.length === 0) return '';
  const lines = closest.map((c) => `- asking $${c.soldPrice.toFixed(2)} — ${c.title}`);
  return ['Closest listings, shown to the customer next to the estimate:', ...lines].join('\n');
}

function askingPriceLines(ctx: AppraisalContext): string {
  return `MARKET DATA — eBay ASKING prices for current listings. None of these are confirmed sales:
Asking range: ${ctx.priceRangeLabel} — ${ctx.trimmedPrices.length} listings
Median asking price: $${ctx.trimmedMedian}
${ctx.listingsText}

${closestListingLines(ctx)}

Estimate what a reseller could realistically SELL this item for on eBay, in its actual condition: the item price, before eBay fees and shipping. Do not estimate what it will bring at this auction. Sellers often ask more than buyers pay, so do not treat the asking range or its median as the value. Rely on the listings closest to this item in type, style, size and condition, and ignore the ones that are not comparable. The estimate must make sense beside the closest listings: the top of the range should not exceed their asking prices unless this item is clearly better, and then say why in the description.`;
}

function forgeryLines(ctx: AppraisalContext): string {
  return [
    `FORGERY RISK: ${ctx.forgeryRiskLevel}${ctx.forgeryNotes ? ' — ' + ctx.forgeryNotes : ''}`,
    ctx.authenticValueNotes ? 'If authentic: ' + ctx.authenticValueNotes : '',
    ctx.replicaValueNotes ? 'If replica: ' + ctx.replicaValueNotes : '',
  ].join('\n');
}

export function appraiserPrompt(ctx: AppraisalContext): string {
  return `You are a professional auction appraiser. Based on the data below, provide a price estimate and listing description.

ITEM: ${ctx.title}
CATEGORY: ${ctx.category}
AUCTION DESCRIPTION: ${ctx.description}
MATCH TYPE: ${ctx.matchType} (confidence: ${ctx.confidenceScore})
CONFIDENCE BASIS: ${ctx.confidenceLabel}

FAKE RISK: ${ctx.fakeRiskLevel}${ctx.fakeRiskNotes ? ' — ' + ctx.fakeRiskNotes : ''}

${forgeryLines(ctx)}

${askingPriceLines(ctx)}

IMAGE ANALYSIS:
${ctx.imageAnalysis}

Return ONLY a valid JSON object, no markdown, no explanation:
{
  "estimateMin": number,
  "estimateMax": number,
  "description": "2-3 sentence eBay listing description",
  "fakeRisk": "none|low|medium|high",
  "fakeNotes": "specific notes about authenticity concerns or null",
  "confidenceLevel": "high|medium|low",
  "confidenceReason": "one sentence"
}

${ESTIMATE_RULES}`;
}

export function criticPrompt(ctx: AppraisalContext, appraisal: Appraisal): string {
  return `You are a senior auction expert acting as a critic. Evaluate this appraisal and assign a verdict.

ITEM: ${ctx.title}
EBAY ASKING PRICES, not sales: ${ctx.priceRangeLabel} (${ctx.trimmedPrices.length} listings)
${ctx.listingsText}
${closestListingLines(ctx)}
MATCH CONFIDENCE: ${ctx.confidenceScore} (${ctx.matchType} match)
CONFIDENCE BASIS: ${ctx.confidenceLabel}
FORGERY RISK: ${ctx.forgeryRiskLevel}

APPRAISAL TO EVALUATE:
Estimate: $${appraisal.estimateMin} – $${appraisal.estimateMax}
Description: ${appraisal.description}
Fake risk: ${appraisal.fakeRisk}
Confidence: ${appraisal.confidenceLevel}

VERDICT CRITERIA — assign exactly one:
A = Reserved for confirmed sales. This data has none, so do not assign A.
B = Asking prices for closely comparable items — unconfirmed if achievable. Estimate is reasonable but speculative.
C = Comparables don't closely match this specific item — different year, condition, or variant used.
D = No usable comparables, confidence below 0.4, or item cannot be reliably valued.

ALSO EVALUATE:
1. Is the estimate a believable eBay resale price given the closest listings? Landing below the asking prices is expected; landing above comparable ones is not.
2. Is forgery risk clearly communicated in the description if present?
3. Is the description specific and verifiable — not generic filler?
4. If fake risk is high, is the estimate appropriately lowered?

Return ONLY a valid JSON object, no markdown:
{
  "verdict": "A|B|C|D",
  "verdictNotes": "one sentence explaining the verdict",
  "passed": true or false,
  "score": 0.0 to 1.0,
  "failureReason": "specific reason if passed is false, null if true",
  "suggestions": "what the appraiser should fix on retry, null if passed"
}

ROUTING RULE: verdict D always sets passed to false. Verdicts A, B, C set passed to true unless the estimate is not a believable selling price or forgery risk is not communicated.`;
}

export function appraiserRetryPrompt(ctx: AppraisalContext, previous: Appraisal, critic: CriticResult): string {
  return `You are a professional auction appraiser. Your previous appraisal was rejected by a critic.

CRITIC FEEDBACK: ${critic.failureReason}
SUGGESTIONS: ${critic.suggestions}

ITEM: ${ctx.title}
CATEGORY: ${ctx.category}
DESCRIPTION: ${ctx.description}
${askingPriceLines(ctx)}
MATCH TYPE: ${ctx.matchType} (confidence: ${ctx.confidenceScore})
CONFIDENCE BASIS: ${ctx.confidenceLabel}
FAKE RISK: ${ctx.fakeRiskLevel}
${forgeryLines(ctx)}
IMAGE ANALYSIS: ${ctx.imageAnalysis}
PREVIOUS ESTIMATE: $${previous.estimateMin} – $${previous.estimateMax}

Address the critic feedback directly. Return ONLY a valid JSON object, no markdown:
{
  "estimateMin": number,
  "estimateMax": number,
  "description": "2-3 sentence eBay listing description",
  "fakeRisk": "none|low|medium|high",
  "fakeNotes": "authenticity notes or null",
  "changesFromPrevious": "what you changed and why"
}


${ESTIMATE_RULES}`;
}

export function finalCriticPrompt(ctx: AppraisalContext, revised: Appraisal, firstCritic: CriticResult): string {
  return `You are a senior auction expert acting as a critic. This is the FINAL evaluation — if verdict is D the item goes to human review.

ITEM: ${ctx.title}
EBAY ASKING PRICES, not sales: ${ctx.priceRangeLabel}
${ctx.listingsText}
${closestListingLines(ctx)}
MATCH CONFIDENCE: ${ctx.confidenceScore}
CONFIDENCE BASIS: ${ctx.confidenceLabel}
FORGERY RISK: ${ctx.forgeryRiskLevel}
PREVIOUS FAILURE REASON: ${firstCritic.failureReason}

REVISED APPRAISAL:
Estimate: $${revised.estimateMin} – $${revised.estimateMax}
Description: ${revised.description}
Fake risk: ${revised.fakeRisk}
Changes made: ${revised.changesFromPrevious}

VERDICT CRITERIA — assign exactly one:
A = Reserved for confirmed sales. This data has none, so do not assign A.
B = Asking prices for closely comparable items — unconfirmed if achievable.
C = Comparables don't closely match this specific item.
D = No usable comparables, confidence below 0.4, or cannot be reliably valued.

Be slightly more lenient if the appraiser made genuine improvements addressing the previous failure reason.

Return ONLY a valid JSON object, no markdown:
{
  "verdict": "A|B|C|D",
  "verdictNotes": "one sentence explaining the verdict",
  "passed": true or false,
  "score": 0.0 to 1.0,
  "failureReason": "specific reason if passed is false, null if true"
}

ROUTING RULE: verdict D always sets passed to false. Verdicts A, B, C set passed to true.`;
}
