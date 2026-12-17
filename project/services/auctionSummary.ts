// Auction Summary emails: find auctions that have finished processing and send
// each admin one summary. Shared by the internal API routes (called by the n8n
// "Auction Email Sender") and the local pipeline's own timer. Sending is
// claimed in auction_email_log first, so both can run without double-sending.
import { databaseService } from '@/services/database';
import { sendResendEmail } from '@/services/lead-notifications';
import { ensureJobsTable } from '@/services/pipeline/jobs';

const MIN_CONFIDENCE_TO_INCLUDE = 0.5;
const COMPS_PER_ITEM = 3;
const DEFAULT_ORIGIN = 'https://app.bidsquire.com';

const VERDICT_COLORS: Record<string, string> = {
  A: '#16a34a', // green
  B: '#2563eb', // blue
  C: '#d97706', // amber
  D: '#dc2626', // red
};

export interface ReadyAuction {
  auction_name: string;
  admin_id: string;
  admin_email: string;
  item_count: number;
}

export type SendSummaryResult =
  | { status: 'sent'; sent: number; excluded: number }
  | { status: 'already_sent' }
  | { status: 'no_items' }
  | { status: 'no_recipient' }
  | { status: 'send_failed' };

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function appOrigin(): string {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL || DEFAULT_ORIGIN).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

function formatPrice(price: unknown): string {
  if (price === null || price === undefined || price === '') return '';
  if (typeof price === 'number') return `$${price}`;
  const str = String(price).trim();
  return str.startsWith('$') ? str : `$${str}`;
}

function verdictBadge(verdict: unknown): string {
  const key = String(verdict ?? '').toUpperCase();
  const color = VERDICT_COLORS[key];
  if (!color) return '';
  return `<span style="display:inline-block;background:${color};color:#ffffff;font-weight:700;font-size:13px;padding:2px 9px;border-radius:4px">${key}</span>`;
}

function confidenceScore(item: any): number {
  const raw = item?.final_data?.confidenceScore;
  if (raw === null || raw === undefined || raw === '') return NaN;
  const num = Number(raw);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * Admins listed in SUMMARY_INCLUDE_ALL_ADMIN_IDS (comma-separated user ids) get
 * every valued lot in their summary, each labelled with its confidence, instead
 * of only the lots at or above the usual confidence threshold.
 */
function includesEveryValuedLot(adminId: string): boolean {
  return (process.env.SUMMARY_INCLUDE_ALL_ADMIN_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(adminId);
}

function confidenceLabel(item: any): string {
  const score = confidenceScore(item);
  if (!Number.isFinite(score)) return '';
  const color = score >= MIN_CONFIDENCE_TO_INCLUDE ? '#374151' : '#b45309';
  return `<span style="color:${color};font-size:13px">Confidence ${Math.round(score * 100)}%</span>`;
}

/** Comparable listings, each marked asking or sold. Unmarked older ones are asking prices. */
export function compsHtml(item: any): string {
  const comps = Array.isArray(item?.final_data?.topComps) ? item.final_data.topComps.slice(0, COMPS_PER_ITEM) : [];
  if (comps.length === 0) return '';
  const rows = comps
    .map((c: any) => {
      const price = formatPrice(c?.price);
      const label = c?.priceType === 'sold' ? 'SOLD' : 'ASKING';
      const priceStr = price ? `<strong>${label} ${escapeHtml(price)}</strong> — ` : '';
      const title = escapeHtml(c?.title || 'Comparable');
      const linked = c?.url ? `<a href="${escapeHtml(c.url)}" style="color:#2563eb">${title}</a>` : title;
      return `<div style="margin-left:14px">• ${priceStr}${linked}</div>`;
    })
    .join('');
  return `<div style="margin:6px 0"><div style="color:#374151">Similar eBay listings:</div>${rows}</div>`;
}

function warningsHtml(item: any): string {
  const warnings = Array.isArray(item?.final_data?.warnings)
    ? item.final_data.warnings.filter((w: unknown) => w && String(w).trim())
    : [];
  return warnings
    .map((w: unknown) => `<div style="color:#b45309;margin:3px 0">⚠ ${escapeHtml(String(w))}</div>`)
    .join('');
}

function buildItemHtml(item: any, origin: string): string {
  const lot = escapeHtml(item.lot_number || '—');
  const name = escapeHtml(item.item_name || 'Unnamed item');
  const estimate = escapeHtml(item.researcher_estimate || item.auction_site_estimate || '—');
  return `
    <div style="border-top:1px solid #e5e7eb;padding:16px 0">
      <div style="font-size:17px;font-weight:700;color:#111111">LOT ${lot} — ${name}</div>
      <div style="margin:6px 0;font-size:15px">Estimate: ${estimate} &nbsp;&nbsp; ${verdictBadge(item.critic_verdict)} &nbsp; ${confidenceLabel(item)}</div>
      ${compsHtml(item)}
      ${warningsHtml(item)}
      <div style="margin-top:10px"><a href="${escapeHtml(`${origin}/admin`)}" style="color:#2563eb;font-weight:600">View in Bidsquire →</a></div>
    </div>`;
}

function buildEmailHtml(params: {
  auctionName: string;
  includedItems: any[];
  excludedCount: number;
  auctionUrl: string | null;
}): string {
  const { auctionName, includedItems, excludedCount, auctionUrl } = params;
  const origin = appOrigin();
  const generatedAt = new Date().toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
  const n = includedItems.length;

  const footerParts: string[] = [];
  if (excludedCount > 0) {
    footerParts.push(
      `<div style="margin:4px 0">${excludedCount} low-confidence/rejected item${
        excludedCount !== 1 ? 's were' : ' was'
      } held back for review. <a href="${escapeHtml(
        `${origin}/super-admin/review-queue`
      )}" style="color:#2563eb">Open the review queue →</a></div>`
    );
  }
  if (auctionUrl) {
    footerParts.push(
      `<div style="margin:4px 0"><a href="${escapeHtml(auctionUrl)}" style="color:#2563eb">View auction listing →</a></div>`
    );
  }

  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:600px;margin:0 auto;padding:16px;color:#111111;font-size:16px;line-height:1.5">
      <div style="padding-bottom:12px">
        <div style="font-size:22px;font-weight:800;color:#111111">${escapeHtml(auctionName)}</div>
        <div style="color:#6b7280;font-size:14px;margin-top:4px">
          ${n} item${n !== 1 ? 's' : ''} summarized · Generated ${escapeHtml(generatedAt)}
        </div>
      </div>
      ${includedItems.map((it) => buildItemHtml(it, origin)).join('')}
      <div style="border-top:2px solid #e5e7eb;margin-top:16px;padding-top:12px;color:#6b7280;font-size:14px">
        ${footerParts.join('') || 'All items are included above.'}
      </div>
    </div>`;
}

/**
 * Auctions (auction_name + admin) ready for a summary email. Ready means ALL of:
 *   (a) at least one finished item and a non-empty auction name;
 *   (b) no placeholder created for the admin in the last 20 minutes (n8n lots
 *       carry no auction name until they finish, so a recent one blocks all);
 *   (c) nothing updated in the last 15 minutes — the auction has gone quiet;
 *   (d) no summary already logged for it;
 *   (e) no lot of the admin's still queued or running in the local pipeline.
 */
export async function listReadyAuctions(): Promise<ReadyAuction[]> {
  await ensureJobsTable();
  const client = await databaseService.getClient();
  try {
    const result = await client.query(
      `SELECT g.auction_name, g.admin_id, u.email AS admin_email, g.item_count
       FROM (
         SELECT auction_name,
                admin_id,
                COUNT(*)::int   AS item_count,
                MAX(updated_at) AS last_updated
         FROM auction_items
         WHERE status <> 'processing'
           AND auction_name IS NOT NULL
           AND auction_name <> ''
           AND admin_id IS NOT NULL
         GROUP BY auction_name, admin_id
       ) g
       JOIN users u ON u.id = g.admin_id
       WHERE g.last_updated < NOW() - INTERVAL '15 minutes'
         AND NOT EXISTS (
           SELECT 1 FROM auction_email_log l
           WHERE l.auction_name = g.auction_name
             AND l.admin_id::text = g.admin_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM auction_items p
           WHERE p.admin_id = g.admin_id
             AND p.status = 'processing'
             AND p.created_at > NOW() - INTERVAL '20 minutes'
         )
         AND NOT EXISTS (
           SELECT 1 FROM pipeline_jobs j
           WHERE j.admin_id = g.admin_id
             AND j.status IN ('queued', 'running')
         )
       ORDER BY g.auction_name ASC`
    );
    return result.rows;
  } finally {
    client.release();
  }
}

/**
 * Build and send one auction's summary, at most once. `toOverride` redirects
 * the email (testing only); otherwise it goes to the admin's own address.
 */
export async function sendAuctionSummary(params: {
  auctionName: string;
  adminId: string;
  toOverride?: string;
}): Promise<SendSummaryResult> {
  const { auctionName, adminId } = params;
  const client = await databaseService.getClient();
  try {
    // Claim the send first so concurrent callers cannot both email.
    const claim = await client.query(
      `INSERT INTO auction_email_log (auction_name, admin_id)
       VALUES ($1, $2)
       ON CONFLICT (auction_name, admin_id) DO NOTHING
       RETURNING id`,
      [auctionName, adminId]
    );
    if (claim.rows.length === 0) return { status: 'already_sent' };

    // Release the claim when nothing was sent, so a later attempt can retry.
    const releaseClaim = async () => {
      try {
        await client.query('DELETE FROM auction_email_log WHERE auction_name = $1 AND admin_id::text = $2', [
          auctionName,
          adminId,
        ]);
      } catch (error) {
        console.error('[auctionSummary] could not release claim', error);
      }
    };

    const itemsResult = await client.query(
      `SELECT id, lot_number, item_name, researcher_estimate, auction_site_estimate,
              critic_verdict, review_status, final_data, url, url_main
       FROM auction_items
       WHERE auction_name = $1 AND admin_id = $2 AND status <> 'processing'
       ORDER BY NULLIF(regexp_replace(lot_number, '\\D.*$', ''), '')::bigint NULLS LAST,
                lot_number ASC`,
      [auctionName, adminId]
    );
    const items = itemsResult.rows;
    if (items.length === 0) {
      await releaseClaim();
      return { status: 'no_items' };
    }

    let recipient = (params.toOverride || '').trim();
    if (!recipient) {
      const userResult = await client.query('SELECT email FROM users WHERE id = $1', [adminId]);
      recipient = userResult.rows[0]?.email || '';
    }
    if (!recipient) {
      await releaseClaim();
      return { status: 'no_recipient' };
    }

    // Rejected and unvalued lots are always left out. Low-confidence lots are
    // held back too, unless this admin is set to receive every valued lot.
    const minConfidence = includesEveryValuedLot(adminId) ? 0 : MIN_CONFIDENCE_TO_INCLUDE;
    const includedItems = items.filter(
      (it: any) => (it.review_status || '') !== 'rejected' && confidenceScore(it) >= minConfidence
    );
    const sent = includedItems.length;
    const excluded = items.length - sent;
    const withUrl = items.find((it: any) => it.url_main || it.url);

    const ok = await sendResendEmail({
      to: recipient,
      subject: `Auction Summary: ${auctionName} (${sent} items)`,
      html: buildEmailHtml({
        auctionName,
        includedItems,
        excludedCount: excluded,
        auctionUrl: withUrl ? withUrl.url_main || withUrl.url : null,
      }),
    });
    if (!ok) {
      await releaseClaim();
      return { status: 'send_failed' };
    }

    await client.query(
      'UPDATE auction_email_log SET item_count = $1 WHERE auction_name = $2 AND admin_id::text = $3',
      [sent, auctionName, adminId]
    );
    return { status: 'sent', sent, excluded };
  } finally {
    client.release();
  }
}

/** One pass of the scheduler: email every auction that is ready. */
export async function runAuctionSummaryCycle(): Promise<void> {
  for (const auction of await listReadyAuctions()) {
    try {
      const result = await sendAuctionSummary({ auctionName: auction.auction_name, adminId: auction.admin_id });
      console.info(`[auctionSummary] ${auction.auction_name}: ${result.status}`);
    } catch (error) {
      console.error(`[auctionSummary] ${auction.auction_name} failed`, error);
    }
  }
}
