// Submit one HiBid lot URL for processing. The work itself (duplicate check,
// credit charge, placeholder, hand-off to the pipeline) lives in
// services/pipeline/submitLot.ts so the whole-auction dispatcher can share it.
import type { NextApiRequest, NextApiResponse } from 'next';
import { submitLot, type SubmitLotFailureCode } from '@/services/pipeline/submitLot';
import { ensurePipelineWorker } from '@/services/pipeline/worker';
import { isSuperAdmin, requireUser } from '@/services/apiAuth';

const HTTP_STATUS: Record<SubmitLotFailureCode, number> = {
  INVALID_URL: 400,
  ALREADY_PROCESSING: 409,
  DUPLICATE_URL: 409,
  INSUFFICIENT_CREDITS: 403,
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', ['POST']);
    return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
  }

  const caller = requireUser(req, res, ['admin', 'super_admin', 'metro_manager']);
  if (!caller) return;

  try {
    const { url_main, adminId: requestedAdminId, adminEmail: requestedAdminEmail } = req.body || {};
    // The lot is charged to the session user. Only a super admin may submit on
    // behalf of another admin (adminId / adminEmail in the body).
    const adminId: string =
      isSuperAdmin(caller) && typeof requestedAdminId === 'string' && requestedAdminId ? requestedAdminId : caller.id;
    const adminEmail: string | undefined =
      isSuperAdmin(caller) && requestedAdminEmail
        ? requestedAdminEmail
        : adminId === caller.id ? caller.email || undefined : undefined;
    if (!url_main || typeof url_main !== 'string') {
      return res.status(400).json({ error: 'url_main is required' });
    }

    ensurePipelineWorker();
    const result = await submitLot({ urlMain: url_main, adminId, adminEmail });

    if (result.ok === false) {
      const { code, error, itemId, required } = result;
      return res.status(HTTP_STATUS[code]).json({
        error,
        ...(code === 'INVALID_URL' ? {} : { code }),
        ...(itemId ? { itemId } : {}),
        ...(required !== undefined ? { required } : {}),
      });
    }

    return res.status(200).json({
      success: true,
      status: 'processing',
      itemId: result.itemId,
      message: 'URL submitted for processing. Item will update when complete.',
    });
  } catch (error) {
    console.error('[send-url] failed to submit lot:', error);
    return res.status(500).json({
      error: 'Failed to submit URL for processing',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
