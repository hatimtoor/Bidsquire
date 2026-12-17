// Writes the lot pipeline makes to the main database: read an org's exclusion
// settings, mark a lot excluded, store a finished valuation, or mark a lot
// failed. Each one refunds the fetch credit where the lot produced nothing.
import { databaseService } from '@/services/database';
import { formatEstimate } from './lotMath';
import type { ExclusionSettings, LotJobInput, LotResult, NormalizedLot } from './types';

const EXCLUDED_PREFIX = 'Auto-excluded';
/** Name shown on a lot that could not be processed; also marks it as retryable. */
export const FAILED_ITEM_NAME = 'Failed to fetch - please try again';
const MAX_ERROR_CHARS = 500;

export async function getExclusionSettings(adminId: string): Promise<ExclusionSettings> {
  const user = await databaseService.getUserById(adminId);
  if (!user?.orgId) return {};
  return (await databaseService.getOrgSettings(user.orgId)) || {};
}

async function fetchCost(): Promise<number> {
  const settings = await databaseService.getCreditSettings();
  return settings.item_fetch_cost || 1;
}

export type ExcludeOutcome = 'not_found' | 'already_excluded' | 'excluded';

/**
 * Mark a lot as skipped by the category filter and refund its credit. Safe to
 * repeat: a lot already marked excluded is left alone and not refunded twice.
 */
export async function markItemExcluded(itemId: string, adminId: string, reason: string): Promise<ExcludeOutcome> {
  const client = await databaseService.getClient();
  try {
    const existing = await client.query('SELECT review_rejection_reason FROM auction_items WHERE id = $1', [itemId]);
    if (existing.rows.length === 0) return 'not_found';
    const currentReason: string = existing.rows[0].review_rejection_reason || '';
    if (currentReason.startsWith(EXCLUDED_PREFIX)) return 'already_excluded';

    await client.query(
      `UPDATE auction_items
       SET status = 'research',
           review_status = 'rejected',
           review_rejection_reason = $1,
           ai_description = 'Skipped by category filter',
           updated_at = NOW()
       WHERE id = $2`,
      [`${EXCLUDED_PREFIX}: ${reason ?? ''}`, itemId]
    );
  } finally {
    client.release();
  }
  await refundExcludedItem(itemId, adminId);
  return 'excluded';
}

/**
 * Refund the excluded lot's credit. If the refund fails, the exclusion marker
 * is cleared so a retry repeats both steps instead of skipping the refund.
 */
async function refundExcludedItem(itemId: string, adminId: string): Promise<void> {
  if (!adminId) return; // no owner means no credit was charged
  let refunded = false;
  let failure: unknown = null;
  try {
    refunded = await databaseService.topUpCredits(adminId, 1, 'Refund: item auto-excluded by category filter');
  } catch (error) {
    failure = error;
  }
  if (refunded) return;

  const client = await databaseService.getClient();
  try {
    await client.query(
      `UPDATE auction_items SET review_rejection_reason = NULL, updated_at = NOW()
       WHERE id = $1 AND review_rejection_reason LIKE $2`,
      [itemId, `${EXCLUDED_PREFIX}%`]
    );
  } finally {
    client.release();
  }
  throw new Error(
    `Refund failed for excluded item ${itemId} (admin ${adminId}): ${
      failure instanceof Error ? failure.message : 'credit top-up returned false'
    }`
  );
}

/** Replace the "Fetching…" placeholder with the finished valuation. */
export async function writeLotResult(input: LotJobInput, lot: NormalizedLot, result: LotResult): Promise<void> {
  const updated = await databaseService.updateAuctionItem(input.itemId, {
    url: input.urlMain,
    itemName: lot.title || 'Unnamed Item',
    lotNumber: lot.lotNumber || undefined,
    description: lot.description || undefined,
    category: lot.category || 'Uncategorized',
    auctionSiteEstimate: formatEstimate(result),
    auctionName: lot.auctionName || undefined,
    mainImageUrl: lot.mainImageUrl || undefined,
    images: lot.images,
    aiDescription: result.aiResponse || undefined,
    criticVerdict: result.criticVerdict || undefined,
    criticNotes: result.criticNotes || undefined,
    referenceUrls: result.topComps.map((comp) => comp.url).filter(Boolean),
    finalData: {
      topComps: result.topComps,
      warnings: result.warnings,
      confidenceScore: result.confidenceScore,
    },
    status: 'research',
    assignedTo: 'researcher',
    adminId: input.adminId,
  });
  if (!updated) throw new Error(`Auction item ${input.itemId} no longer exists; result was not saved`);
}

/**
 * Give up on a lot: show the failure on the placeholder and refund the fetch
 * credit. Only acts while the item is still a placeholder, so it cannot
 * overwrite a result or refund twice.
 */
export async function markLotFailed(itemId: string, adminId: string, error: string): Promise<boolean> {
  const client = await databaseService.getClient();
  let wasPlaceholder = false;
  try {
    const result = await client.query(
      `UPDATE auction_items
       SET status = 'research',
           item_name = $1,
           ai_description = $2,
           updated_at = NOW()
       WHERE id = $3 AND status = 'processing'
       RETURNING id`,
      [FAILED_ITEM_NAME, `Pipeline failed: ${error.slice(0, MAX_ERROR_CHARS)}`, itemId]
    );
    wasPlaceholder = result.rows.length > 0;
  } finally {
    client.release();
  }
  if (wasPlaceholder && adminId) {
    await databaseService.topUpCredits(adminId, await fetchCost(), 'Refund: item could not be processed');
  }
  return wasPlaceholder;
}
