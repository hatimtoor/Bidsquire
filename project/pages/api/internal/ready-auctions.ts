// Internal endpoint: lists auctions that are "settled" and ready for a summary
// email, for the n8n scheduler to pick up. Auth: x-internal-secret header
// (pattern per pages/api/internal/*.ts). The readiness rules live in
// services/auctionSummary.ts, shared with the local pipeline's own scheduler.
import type { NextApiRequest, NextApiResponse } from 'next';
import { listReadyAuctions } from '@/services/auctionSummary';

const INTERNAL_SECRET = process.env.INTERNAL_API_SECRET;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    return res.status(200).json({ auctions: await listReadyAuctions() });
  } catch (error) {
    console.error('[internal/ready-auctions]', error);
    return res.status(500).json({
      error: 'Failed to list ready auctions',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
