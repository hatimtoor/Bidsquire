// Accept one HiBid lot URL for processing: reject duplicates, charge the fetch
// credit, create the "Fetching…" placeholder, then hand the lot to whichever
// pipeline is switched on (the local queue, or the legacy n8n webhook).
import { v4 as uuidv4 } from 'uuid';
import { databaseService } from '@/services/database';
import { normalizeUrl, validateUrl } from '@/utils/urlValidation';
import { N8N_LOT_WEBHOOK_URL, pipelineMode } from './config';
import { errorMessage, pipelineLog } from './http';
import { FAILED_ITEM_NAME, markLotFailed } from './itemWrites';
import { enqueueJob } from './jobs';
import type { LotJobInput } from './types';

export type SubmitLotFailureCode = 'INVALID_URL' | 'ALREADY_PROCESSING' | 'DUPLICATE_URL' | 'INSUFFICIENT_CREDITS';

export type SubmitLotResult =
  | { ok: true; itemId: string }
  | { ok: false; code: SubmitLotFailureCode; error: string; itemId?: string; required?: number };

export interface SubmitLotRequest {
  urlMain: string;
  adminId?: string;
  adminEmail?: string;
  /** Send the internal "new auction fetch" alert. Off for bulk auction dispatch. */
  notify?: boolean;
}

function sendLeadNotification(adminId: string, urlMain: string, itemId: string): void {
  databaseService
    .getUserById(adminId)
    .then(async (adminUser) => {
      if (!adminUser) return;
      const { notifyAuctionFetched } = await import('@/services/lead-notifications');
      await notifyAuctionFetched({
        adminName: adminUser.name,
        adminEmail: adminUser.email,
        auctionUrl: urlMain,
        itemId,
      });
    })
    .catch((error) => pipelineLog.error('auction fetch alert failed', errorMessage(error)));
}

/** Legacy path: hand the lot to the n8n workflow, which calls back when done. */
function sendToN8n(input: LotJobInput): void {
  fetch(N8N_LOT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url_main: input.urlMain,
      itemId: input.itemId,
      ...(input.adminId ? { adminId: input.adminId } : {}),
      ...(input.adminEmail ? { adminEmail: input.adminEmail } : {}),
    }),
  })
    .then((response) => pipelineLog.info(`n8n acknowledged lot ${input.itemId}: ${response.status}`))
    .catch((error) => {
      pipelineLog.error(`n8n did not accept lot ${input.itemId}`, errorMessage(error));
      return databaseService.updateItem(input.itemId, { status: 'research', itemName: FAILED_ITEM_NAME });
    })
    .catch((error) => pipelineLog.error(`could not mark lot ${input.itemId} failed`, errorMessage(error)));
}

async function chargeFetchCredit(adminId: string, urlMain: string): Promise<{ charged: boolean; cost: number }> {
  const creditSettings = await databaseService.getCreditSettings();
  const cost = creditSettings.item_fetch_cost || 1;
  if (!(await databaseService.hasEnoughCredits(adminId, cost))) return { charged: false, cost };
  const charged = await databaseService.deductCredits(adminId, cost, `Item Fetch: ${urlMain}`);
  return { charged, cost };
}

export async function submitLot(request: SubmitLotRequest): Promise<SubmitLotResult> {
  const { urlMain, adminId, adminEmail, notify = true } = request;

  const validation = validateUrl(urlMain);
  if (!validation.isValid) {
    return { ok: false, code: 'INVALID_URL', error: validation.error || 'Invalid URL pattern' };
  }

  // Scoped to the admin, so one admin's lots are never another's duplicates.
  const existingItem = await databaseService.findItemByUrl(urlMain, adminId);
  const retryingFailedLot = Boolean(existingItem) && existingItem!.itemName === FAILED_ITEM_NAME;
  if (existingItem && existingItem.status === 'processing') {
    return { ok: false, code: 'ALREADY_PROCESSING', error: 'This URL is already being processed', itemId: existingItem.id };
  }
  if (existingItem && !retryingFailedLot) {
    return { ok: false, code: 'DUPLICATE_URL', error: 'This URL has already been fetched', itemId: existingItem.id };
  }

  if (adminId) {
    const { charged, cost } = await chargeFetchCredit(adminId, urlMain);
    if (!charged) {
      return { ok: false, code: 'INSUFFICIENT_CREDITS', error: 'Insufficient credits', required: cost };
    }
  }

  // The placeholder's admin must exist (foreign key), so drop an unknown id.
  const adminExists = adminId ? Boolean(await databaseService.getUserById(adminId)) : false;
  if (adminId && !adminExists) pipelineLog.warn(`admin ${adminId} not found; lot stored without an owner`);

  const placeholderName = `Fetching: ${normalizeUrl(urlMain)}`;
  let itemId: string;
  if (retryingFailedLot) {
    // A lot that failed earlier was refunded; run it again on the same row.
    itemId = existingItem!.id;
    await databaseService.updateItem(itemId, { status: 'processing', itemName: placeholderName });
  } else {
    itemId = uuidv4();
    const now = new Date();
    await databaseService.createItem({
      id: itemId,
      url: urlMain,
      itemName: placeholderName,
      status: 'processing',
      adminId: adminExists ? adminId : undefined,
      adminEmail: adminEmail || undefined,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (adminId && notify) sendLeadNotification(adminId, urlMain, itemId);

  const input: LotJobInput = { itemId, adminId: adminId || '', adminEmail, urlMain };
  if (pipelineMode() === 'local') {
    // The worker (started by the API routes and the health check) picks it up.
    try {
      await enqueueJob({ kind: 'lot', itemId, adminId, payload: { ...input } });
    } catch (error) {
      // Charged but not queued: fail the placeholder, which also refunds it.
      await markLotFailed(itemId, adminId || '', `Could not queue lot: ${errorMessage(error)}`);
      throw error;
    }
  } else {
    sendToN8n(input);
  }
  return { ok: true, itemId };
}
