// Internal endpoint for the local pipeline's queue. Auth: x-internal-secret.
//
// GET  → queue counts by status, the most recent job errors, and the mode.
// POST { adminId?, olderThanMinutes?, limit? } → re-queue placeholders stuck in
//      "processing" with no job behind them (for example lots n8n dropped).
//      These were already charged when first submitted, so no credit is taken.
import type { NextApiRequest, NextApiResponse } from 'next';
import { pipelineMode } from '@/services/pipeline/config';
import { enqueueJob, findStuckPlaceholders, queueSnapshot } from '@/services/pipeline/jobs';
import { ensurePipelineWorker } from '@/services/pipeline/worker';

const INTERNAL_SECRET = process.env.INTERNAL_API_SECRET;
const DEFAULT_OLDER_THAN_MINUTES = 30;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 1000;

function positiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!INTERNAL_SECRET || req.headers['x-internal-secret'] !== INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    if (req.method === 'GET') {
      ensurePipelineWorker();
      return res.status(200).json({ mode: pipelineMode(), ...(await queueSnapshot()) });
    }

    if (req.method === 'POST') {
      if (pipelineMode() !== 'local') {
        return res.status(409).json({ error: 'PIPELINE_MODE is not "local"; nothing would process re-queued lots' });
      }
      const { adminId, olderThanMinutes, limit } = req.body || {};
      const stuck = await findStuckPlaceholders({
        adminId: typeof adminId === 'string' && adminId ? adminId : undefined,
        olderThanMinutes: positiveInt(olderThanMinutes, DEFAULT_OLDER_THAN_MINUTES),
        limit: Math.min(positiveInt(limit, DEFAULT_LIMIT), MAX_LIMIT),
      });
      for (const item of stuck) {
        await enqueueJob({
          kind: 'lot',
          itemId: item.id,
          adminId: item.admin_id,
          payload: { itemId: item.id, adminId: item.admin_id, urlMain: item.url },
        });
      }
      ensurePipelineWorker();
      return res.status(200).json({ success: true, requeued: stuck.length });
    }

    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('[internal/pipeline-jobs]', error);
    return res.status(500).json({
      error: 'Pipeline queue request failed',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
