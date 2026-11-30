// One user. Every method needs a signed-in user:
//   GET    → yourself, someone in your org, or anyone if you are a super admin.
//   PUT    → super admin only.
//   DELETE → super admin, or an admin removing one of their own team members.
// Password hashes are never returned.
import type { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { canManageUser, isSuperAdmin, requireUser, TEAM_MEMBER_ROLES, toPublicUser } from '@/services/apiAuth';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const id = String(req.query.id || '');
  const allowed = ['GET', 'PUT', 'DELETE'];
  if (!allowed.includes(req.method || '')) {
    res.setHeader('Allow', allowed);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  try {
    const caller = requireUser(req, res);
    if (!caller) return;

    const target = await databaseService.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });

    if (req.method === 'GET') {
      if (caller.id !== target.id && !canManageUser(caller, target)) {
        return res.status(403).json({ error: 'You do not have permission to do this' });
      }
      return res.status(200).json(toPublicUser(target));
    }

    if (req.method === 'PUT') {
      if (!isSuperAdmin(caller)) {
        return res.status(403).json({ error: 'You do not have permission to do this' });
      }
      const updatedUser = await databaseService.updateUser(id, req.body || {});
      if (!updatedUser) return res.status(404).json({ error: 'User not found' });
      return res.status(200).json(toPublicUser(updatedUser));
    }

    // DELETE: an admin may only remove team members of their own org, never themselves.
    const adminRemovingTeamMember =
      caller.role === 'admin' &&
      caller.id !== target.id &&
      canManageUser(caller, target) &&
      TEAM_MEMBER_ROLES.includes(target.role);
    if (!isSuperAdmin(caller) && !adminRemovingTeamMember) {
      return res.status(403).json({ error: 'You do not have permission to do this' });
    }
    const success = await databaseService.deleteUser(id);
    if (!success) return res.status(404).json({ error: 'User not found' });
    return res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('[api/users/[id]]', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'User request failed' });
  }
}
