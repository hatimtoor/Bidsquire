// User collection. Both methods need a signed-in user:
//   GET  → a super admin sees every user; an admin sees their own org's users.
//   POST → super admin only (org admins add team members via /api/users/manage).
// Password hashes are never returned.
import type { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { ALL_ROLES, isSuperAdmin, requireUser, toPublicUser, type UserRole } from '@/services/apiAuth';

const MIN_PASSWORD_LENGTH = 8;

async function listUsers(req: NextApiRequest, res: NextApiResponse) {
  const caller = requireUser(req, res, ['super_admin', 'admin', 'metro_manager']);
  if (!caller) return;

  let users;
  if (isSuperAdmin(caller)) {
    users = await databaseService.getAllUsers();
  } else if (caller.orgId) {
    users = await databaseService.getUsersByOrg(caller.orgId);
  } else {
    users = await databaseService.getTeamMembersByAdmin(caller.id);
  }
  return res.status(200).json(users.map(toPublicUser));
}

async function createUser(req: NextApiRequest, res: NextApiResponse) {
  const caller = requireUser(req, res, ['super_admin']);
  if (!caller) return;

  const { name, email, password, role, orgId, isActive } = req.body || {};
  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'Name, email, password, and role are required.' });
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long` });
  }
  if (!ALL_ROLES.includes(role as UserRole)) {
    return res.status(400).json({ error: 'Unknown role' });
  }

  const existingUser = await databaseService.getUserByEmail(email);
  if (existingUser) return res.status(200).json(toPublicUser(existingUser));

  const newUser = await databaseService.createUser(
    { name, email, password, role, orgId: orgId || undefined, isActive: isActive !== false } as any,
    caller.id
  );
  return res.status(201).json(toPublicUser(newUser));
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'GET') return await listUsers(req, res);
    if (req.method === 'POST') return await createUser(req, res);
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  } catch (error) {
    console.error('[api/users]', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: req.method === 'POST' ? 'Failed to create user' : 'Failed to fetch users' });
  }
}
