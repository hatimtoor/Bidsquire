// Prompt text for every Claude step, copied verbatim from the n8n workflow so
// the model sees the same instructions it always has.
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

export function textMatchPrompt(lot: LotText, googleResultsText: string): string {
  return `Compare this HiBid auction item against the eBay search results to evaluate text/description match quality.

HIBID ITEM:
Title: ${lot.title}
Description: ${lot.description}
Category: ${lot.category}

EBAY SEARCH RESULTS FOUND:
${googleResultsText}

Evaluate how well the titles, descriptions, and specifications align — independent of any image comparison.

Return ONLY a valid JSON object, no markdown:
{
  "textMatchScore": 0.0 to 1.0,
  "textMatchNotes": "brief explanation"
}`;
}

export const BLIND_IMAGE_MATCH_PROMPT = `Compare the first set of images to the second set of images. Do they show the same physical object — same item, same specific unit, not just the same category of product?

Return ONLY a valid JSON object, no markdown:
{
  "imageMatchScore": 0.0 to 1.0,
  "sameObject": true or false,
  "visualNotes": "brief factual observation, no item identification"
}`;

export function imageAnalysisPrompt(title: string): string {
  return `You are a professional auction appraiser. Analyze these item images and describe:
1. Physical condition (excellent/good/fair/poor)
2. Any visible damage, wear, or restoration
3. Any visible makers marks, signatures, labels, or identifying features
4. Material composition if identifiable
5. Approximate age indicators

Item context: ${title}

Be specific and factual. This analysis will be used for pricing.`;
}

function forgeryLines(ctx: AppraisalContext): string {
  return [
    `FORGERY RISK: ${ctx.forgeryRiskLevel}${ctx.forgeryNotes ? ' — ' + ctx.forgeryNotes : ''}`,
    ctx.authenticValueNotes ? 'If authentic: ' + ctx.authenticValueNotes : '',
    ctx.replicaValueNotes ? 'If replica: ' + ctx.replicaValueNotes : '',
  ].join('\n');
}

export function appraiserPrompt(ctx: AppraisalContext): string {
  const verification =
    ctx.survivingListingsCount > 0
      ? `${ctx.survivingListingsCount} eBay listings passed image verification`
      : 'No eBay listings passed image verification — relying on text/category match only';
  return `You are a professional auction appraiser. Based on the data below, provide a price estimate and listing description.

ITEM: ${ctx.title}
CATEGORY: ${ctx.category}
AUCTION DESCRIPTION: ${ctx.description}
MATCH TYPE: ${ctx.matchType} (confidence: ${ctx.confidenceScore})
CONFIDENCE BASIS: ${ctx.confidenceLabel}
${verification}

FAKE RISK: ${ctx.fakeRiskLevel}${ctx.fakeRiskNotes ? ' — ' + ctx.fakeRiskNotes : ''}

${forgeryLines(ctx)}

MARKET DATA:
Sold price range (ground truth): ${ctx.priceRangeLabel} — ${ctx.trimmedPrices.length} sold listings
Currently listed on eBay: ${ctx.activeRangeLabel} — ${ctx.activePrices.length} active listings
Median sold price: $${ctx.trimmedMedian}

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
MARKET RANGE: ${ctx.priceRangeLabel} (${ctx.trimmedPrices.length} sold listings)
ACTIVE LISTINGS: ${ctx.activeRangeLabel}
MATCH CONFIDENCE: ${ctx.confidenceScore} (${ctx.matchType} match)
CONFIDENCE BASIS: ${ctx.confidenceLabel}
FORGERY RISK: ${ctx.forgeryRiskLevel}

APPRAISAL TO EVALUATE:
Estimate: $${appraisal.estimateMin} – $${appraisal.estimateMax}
Description: ${appraisal.description}
Fake risk: ${appraisal.fakeRisk}
Confidence: ${appraisal.confidenceLevel}

VERDICT CRITERIA — assign exactly one:
A = Sold comps found, same condition, same time period — gold standard. Estimate is well-grounded.
B = Active listings only or asking prices used — unconfirmed if achievable. Estimate is reasonable but speculative.
C = Comparables don't closely match this specific item — different year, condition, or variant used.
D = No usable comparables, confidence below 0.4, or item cannot be reliably valued.

ALSO EVALUATE:
1. Does the estimate fall within or reasonably near the market range?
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

ROUTING RULE: verdict D always sets passed to false. Verdicts A, B, C set passed to true unless the estimate is wildly outside the market range or forgery risk is not communicated.`;
}

export function appraiserRetryPrompt(ctx: AppraisalContext, previous: Appraisal, critic: CriticResult): string {
  return `You are a professional auction appraiser. Your previous appraisal was rejected by a critic.

CRITIC FEEDBACK: ${critic.failureReason}
SUGGESTIONS: ${critic.suggestions}

ITEM: ${ctx.title}
CATEGORY: ${ctx.category}
DESCRIPTION: ${ctx.description}
Sold price range (ground truth): ${ctx.priceRangeLabel} — ${ctx.trimmedPrices.length} sold listings
Currently listed on eBay: ${ctx.activeRangeLabel} — ${ctx.activePrices.length} active listings
Median sold price: $${ctx.trimmedMedian}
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
MARKET RANGE: ${ctx.priceRangeLabel}
ACTIVE LISTINGS: ${ctx.activeRangeLabel}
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
A = Sold comps found, same condition, same time period — gold standard.
B = Active listings only — asking prices, unconfirmed if achievable.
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
