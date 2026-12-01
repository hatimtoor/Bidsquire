// Shared whole-auction dispatch helpers. Used by the admin flow
// (pages/api/webhook/send-auction.ts) and the Metro Manager flow
// (pages/api/metro/auctions.ts). The dispatcher feeds every lot through the
// normal per-lot path, so credits/duplicates/filters all behave as usual and
// re-dispatch is safe. With PIPELINE_MODE=local the dispatcher is a job on this
// server; otherwise it is the n8n "Auction Dispatcher" workflow.
import { HIBID_SCRAPER_BASE, N8N_AUCTION_DISPATCH_URL, pipelineMode } from '@/services/pipeline/config';
import { enqueueJob } from '@/services/pipeline/jobs';
import { ensurePipelineWorker } from '@/services/pipeline/worker';

const N8N_ACK_TIMEOUT_MS = 10_000;
const AUCTION_JOB_ATTEMPTS = 3;

export interface ScrapedAuction {
  auctionName: string;
  totalLots: number;
  lots: any[];
}

// Scrape a catalog page for its name + full lot count. Returns null if the page
// can't be read (caller decides how to handle — 422, or fall back to defaults).
export async function scrapeAuction(auctionUrl: string): Promise<ScrapedAuction | null> {
  let scrape: any = null;
  try {
    const res = await fetch(`${HIBID_SCRAPER_BASE}/api/scrape-auction?url=${encodeURIComponent(auctionUrl)}`, {
      cache: 'no-store',
    });
    if (res.ok) {
      scrape = await res.json();
    } else {
      console.error(`[auctionDispatch] scraper returned ${res.status}`);
    }
  } catch (e) {
    console.error('[auctionDispatch] scraper request failed:', e);
  }

  const auctionName: string = scrape?.auction_name;
  const totalLots: number =
    Number(scrape?.total_lots) || (Array.isArray(scrape?.lots) ? scrape.lots.length : 0);

  if (!scrape || !Array.isArray(scrape.lots) || totalLots <= 0 || !auctionName) {
    return null;
  }
  return { auctionName, totalLots, lots: scrape.lots };
}

interface DispatchRequest {
  auctionUrl: string;
  adminId: string;
  adminEmail?: string;
}

// Legacy path: fire-and-forget the n8n dispatcher (bounded to 10s; it acks fast
// with dispatch_started and keeps working in the background).
async function fireN8nDispatcher(payload: DispatchRequest): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), N8N_ACK_TIMEOUT_MS);
  try {
    const response = await fetch(N8N_AUCTION_DISPATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auction_url: payload.auctionUrl,
        adminId: payload.adminId,
        adminEmail: payload.adminEmail,
      }),
      signal: controller.signal,
    });
    console.info(`[auctionDispatch] dispatcher acked: ${response.status}`);
  } catch (err) {
    console.error('[auctionDispatch] dispatcher error:', err instanceof Error ? err.message : err);
  } finally {
    clearTimeout(timeout);
  }
}

// Start dispatching every lot of an auction. Returns as soon as the work is
// handed off; lots then flow through the normal per-lot pipeline.
export async function fireAuctionDispatcher(payload: DispatchRequest): Promise<void> {
  if (pipelineMode() !== 'local') {
    await fireN8nDispatcher(payload);
    return;
  }
  await enqueueJob({
    kind: 'auction',
    adminId: payload.adminId,
    payload: { ...payload },
    maxAttempts: AUCTION_JOB_ATTEMPTS,
  });
  ensurePipelineWorker();
}
