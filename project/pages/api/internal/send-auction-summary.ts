// Internal endpoint: builds and sends the Auction Summary email for a settled
// auction, then records it so it's only ever sent once. Auth: x-internal-secret.
//
// POST { auction_name, admin_id }.  Optional ?to=<email> overrides the recipient
// (dry-run testing only; still gated behind the internal secret). The email
// itself is built in services/auctionSummary.ts.
import type { NextApiRequest, NextApiResponse } from 'next';
import { sendAuctionSummary } from '@/services/auctionSummary';

const INTERNAL_SECRET = process.env.INTERNAL_API_SECRET;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { auction_name, admin_id } = req.body || {};
  if (!auction_name || !admin_id) {
    return res.status(400).json({ error: 'auction_name and admin_id are required' });
  }

  try {
    const result = await sendAuctionSummary({
      auctionName: auction_name,
      adminId: admin_id,
      toOverride: ((req.query.to as string) || '').trim(),
    });
    switch (result.status) {
      case 'sent':
        return res.status(200).json({ success: true, sent: result.sent, excluded: result.excluded });
      case 'already_sent':
        return res.status(200).json({ alreadySent: true });
      case 'no_items':
        return res.status(404).json({ error: 'No items found for this auction' });
      case 'no_recipient':
        return res.status(400).json({ error: 'No recipient email available for this admin' });
      default:
        return res.status(502).json({ error: 'Failed to send auction summary email' });
    }
  } catch (error) {
    console.error('[internal/send-auction-summary]', error);
    return res.status(500).json({
      error: 'Failed to send auction summary',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
