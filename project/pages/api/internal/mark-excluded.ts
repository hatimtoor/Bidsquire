// Internal endpoint: marks an auction item as auto-excluded by the category
// filter and refunds the 1 credit spent fetching it. Called by the n8n scraper
// pipeline. Auth: x-internal-secret header (same pattern as item-db/*.ts).
//
// Idempotency: n8n may retry. An item already marked excluded is left alone and
// not refunded again (see markItemExcluded, shared with the local pipeline).
import type { NextApiRequest, NextApiResponse } from 'next';
import { markItemExcluded } from '@/services/pipeline/itemWrites';

const INTERNAL_SECRET = process.env.INTERNAL_API_SECRET;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { itemId, adminId, reason } = req.body || {};
  if (!itemId || !adminId) {
    return res.status(400).json({ error: 'itemId and adminId are required' });
  }

  try {
    const outcome = await markItemExcluded(itemId, adminId, reason ?? '');
    if (outcome === 'not_found') return res.status(404).json({ error: 'Item not found' });
    if (outcome === 'already_excluded') return res.status(200).json({ success: true, alreadyExcluded: true });
    return res.status(200).json({ success: true, refunded: true });
  } catch (error) {
    console.error('[internal/mark-excluded]', error);
    return res.status(500).json({
      error: 'Failed to mark item excluded',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
