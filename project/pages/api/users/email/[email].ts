// Look a user up by email. Signed-in admins only, and only for users they may
// manage; the password hash is never returned.
import type { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { canManageUser, requireUser, toPublicUser } from '@/services/apiAuth';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  try {
    const caller = requireUser(req, res, ['super_admin', 'admin', 'metro_manager']);
    if (!caller) return;

    const user = await databaseService.getUserByEmail(String(req.query.email || ''));
    // Same reply for "no such user" and "not yours", so emails cannot be probed.
    if (!user || !canManageUser(caller, user)) {
      return res.status(404).json({ error: 'User not found' });
    }
    return res.status(200).json(toPublicUser(user));
  } catch (error) {
    console.error('[api/users/email]', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Failed to fetch user' });
  }
}
