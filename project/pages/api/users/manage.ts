// Create or delete users from the admin screens. Signed-in admins only:
//   POST   → an org admin adds team members to their own org; only a super
//            admin can create admins, metro managers or other super admins.
//   DELETE → a super admin, or an admin removing one of their own team members.
import type { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import {
  ALL_ROLES,
  canManageUser,
  isSuperAdmin,
  requireUser,
  TEAM_MEMBER_ROLES,
  type UserRole,
} from '@/services/apiAuth';

async function createUser(req: NextApiRequest, res: NextApiResponse) {
  const caller = requireUser(req, res, ['super_admin', 'admin']);
  if (!caller) return;

  const { userData } = req.body || {};
  if (!userData) {
    return res.status(400).json({ error: 'User data and createdBy are required.' });
  }
  if (!userData.name || !userData.email || !userData.password || !userData.role) {
    return res.status(400).json({ error: 'Name, email, password, and role are required.' });
  }
  const allowedRoles = isSuperAdmin(caller) ? ALL_ROLES : TEAM_MEMBER_ROLES;
  if (!allowedRoles.includes(userData.role as UserRole)) {
    return res.status(403).json({ error: 'You cannot create a user with this role' });
  }

  // The creator and the org always come from the session, never from the body.
  const newUser = await databaseService.createUserWithCredits(
    { ...userData, isActive: userData.isActive !== false, orgId: caller.orgId },
    caller.id
  );

  return res.status(201).json({
    success: true,
    message: 'User created successfully',
    user: {
      id: newUser.id,
      name: newUser.name,
      email: newUser.email,
      role: newUser.role,
      isActive: newUser.isActive,
      createdAt: newUser.createdAt,
      updatedAt: newUser.updatedAt,
      createdBy: newUser.createdBy,
    },
  });
}

async function deleteUser(req: NextApiRequest, res: NextApiResponse) {
  const caller = requireUser(req, res, ['super_admin', 'admin']);
  if (!caller) return;

  const { userId } = req.query;
  if (!userId || typeof userId !== 'string') {
    return res.status(400).json({ error: 'User ID is required.' });
  }

  const target = await databaseService.getUserById(userId);
  if (!target) return res.status(404).json({ error: 'User not found' });

  const adminRemovingTeamMember =
    caller.id !== target.id && canManageUser(caller, target) && TEAM_MEMBER_ROLES.includes(target.role);
  if (!isSuperAdmin(caller) && !adminRemovingTeamMember) {
    return res.status(403).json({ error: 'You do not have permission to do this' });
  }

  // Deleting the user also deletes their credits (ON DELETE CASCADE).
  const success = await databaseService.deleteUser(userId);
  if (!success) return res.status(404).json({ error: 'User not found' });
  return res.status(200).json({ success: true, message: 'User deleted successfully' });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'POST') return await createUser(req, res);
    if (req.method === 'DELETE') return await deleteUser(req, res);
    res.setHeader('Allow', ['POST', 'DELETE']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  } catch (error) {
    console.error('[api/users/manage]', error instanceof Error ? error.message : error);
    return res.status(500).json({
      error: req.method === 'POST' ? 'Failed to create user' : 'Failed to delete user',
      details: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
