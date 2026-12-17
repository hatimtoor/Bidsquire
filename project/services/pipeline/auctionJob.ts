// Whole-auction dispatch, replacing the n8n "Auction Dispatcher": walk the
// catalog page by page and submit every lot through the normal per-lot path, so
// credits, duplicate checks and filters behave exactly as for a single lot.
// Re-running it is safe — lots already submitted are skipped as duplicates.
import { errorMessage, pipelineLog } from './http';
import { scrapeAuctionPage } from './sources';
import { submitLot } from './submitLot';

const MAX_CATALOG_PAGES = 200;

/** Auction houses list pick-up, payment and bidding notes as lots marked like this. */
const NOTICE_LOT_TITLE = /\(\s*do not bid\s*\)/i;

/** A failure that retrying cannot fix; the job is failed immediately. */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

export interface AuctionJobPayload {
  auctionUrl: string;
  adminId: string;
  adminEmail?: string;
}

export interface AuctionDispatchSummary {
  submitted: number;
  skipped: number;
  pages: number;
}

export async function runAuctionJob(payload: AuctionJobPayload): Promise<AuctionDispatchSummary> {
  const summary: AuctionDispatchSummary = { submitted: 0, skipped: 0, pages: 0 };
  let page: number | null = 1;

  while (page && summary.pages < MAX_CATALOG_PAGES) {
    const scraped = await scrapeAuctionPage(payload.auctionUrl, page);
    summary.pages += 1;

    for (const lot of scraped.lots || []) {
      if (!lot.url) continue;
      if (NOTICE_LOT_TITLE.test(lot.title || '')) {
        summary.skipped += 1;
        continue;
      }
      let result;
      try {
        result = await submitLot({
          urlMain: lot.url,
          adminId: payload.adminId,
          adminEmail: payload.adminEmail,
          notify: false,
        });
      } catch (error) {
        throw new Error(`Could not submit lot ${lot.lot_number || lot.url}: ${errorMessage(error)}`);
      }
      if (result.ok) {
        summary.submitted += 1;
      } else if (result.code === 'INSUFFICIENT_CREDITS') {
        throw new PermanentJobError(
          `Credits exhausted mid-auction after ${summary.submitted} lots — dispatch halted`
        );
      } else {
        summary.skipped += 1;
      }
    }

    const nextPage = Number(scraped.next_page);
    page = Number.isFinite(nextPage) && nextPage > page ? nextPage : null;
  }

  pipelineLog.info(
    `auction dispatch finished: ${summary.submitted} lots queued, ${summary.skipped} skipped, ${summary.pages} pages`
  );
  return summary;
}
