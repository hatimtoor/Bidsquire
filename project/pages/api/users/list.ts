import { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { isSuperAdmin, requireUser } from '@/services/apiAuth';

// Team list for the signed-in user's org. Without an org, the legacy fallback
// lists the team the caller created; only a super admin may name another
// admin with ?adminId=.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  try {
    const caller = requireUser(req, res);
    if (!caller) return;
    const { adminId } = req.query;

    let users;
    if (caller.orgId) {
      // Org-based: return all team members in this org
      users = await databaseService.getUsersByOrg(caller.orgId);
    } else if (isSuperAdmin(caller) && adminId && typeof adminId === 'string') {
      // Legacy fallback: scope by admin creator (super admin may pick the admin)
      users = await databaseService.getTeamMembersByAdmin(adminId);
    } else {
      // Legacy fallback: the caller's own team
      users = await databaseService.getTeamMembersByAdmin(caller.id);
    }

    return res.status(200).json({
      success: true,
      users: users.map(u => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        isActive: u.isActive,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
        createdBy: u.createdBy,
        orgId: u.orgId,
      })),
    });
  } catch (error) {
    console.error('Error getting team members:', error);
    return res.status(500).json({
      error: 'Failed to get team members',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
