// Login and role checks for API routes. A route calls requireUser() first and
// returns straight away when it yields null (the 401/403 is already sent).
import { timingSafeEqual } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { verifyToken } from '@/services/auth';
import type { UserAccount } from '@/types/auction';

export type UserRole = UserAccount['role'];

export interface SessionUser {
  id: string;
  email: string;
  role: UserRole;
  orgId: string | null;
}

/** Roles an org admin may hand out; only a super admin can create admins. */
export const TEAM_MEMBER_ROLES: UserRole[] = ['researcher', 'photographer', 'researcher2', 'operator'];
export const ALL_ROLES: UserRole[] = [...TEAM_MEMBER_ROLES, 'admin', 'metro_manager', 'super_admin'];

export function getSessionUser(req: NextApiRequest): SessionUser | null {
  const decoded = verifyToken(req);
  if (!decoded || typeof decoded === 'string' || !decoded.id || !decoded.role) return null;
  return {
    id: String(decoded.id),
    email: String(decoded.email || ''),
    role: decoded.role as UserRole,
    orgId: decoded.orgId ? String(decoded.orgId) : null,
  };
}

/**
 * The signed-in user, or null after replying 401 (not signed in) or 403
 * (signed in, but not one of `roles`).
 */
export function requireUser(req: NextApiRequest, res: NextApiResponse, roles?: UserRole[]): SessionUser | null {
  const user = getSessionUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  if (roles && !roles.includes(user.role)) {
    res.status(403).json({ error: 'You do not have permission to do this' });
    return null;
  }
  return user;
}

export function isSuperAdmin(user: SessionUser): boolean {
  return user.role === 'super_admin';
}

/** True when the caller may see or manage `target`: a super admin, or the same org. */
export function canManageUser(caller: SessionUser, target: Pick<UserAccount, 'id' | 'orgId' | 'createdBy'>): boolean {
  if (isSuperAdmin(caller)) return true;
  if (caller.orgId && target.orgId === caller.orgId) return true;
  return target.createdBy === caller.id;
}

/**
 * Constant-time comparison of a supplied secret against the expected one.
 * False when either is missing or empty, so an unset env var never matches.
 */
export function secretMatches(supplied: unknown, expected: string | undefined): boolean {
  if (!expected || typeof supplied !== 'string' || !supplied) return false;
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

/**
 * True only for server-to-server calls (n8n, the pipeline) that send the
 * `x-internal-secret` header matching INTERNAL_API_SECRET. Always false when
 * INTERNAL_API_SECRET is unset or empty.
 */
export function isInternalRequest(req: NextApiRequest): boolean {
  return secretMatches(req.headers['x-internal-secret'], process.env.INTERNAL_API_SECRET);
}

/** A user record safe to send to a browser: no password hash, no eBay tokens. */
export function toPublicUser(user: UserAccount): Omit<UserAccount, 'password'> {
  const { password: _password, ...rest } = user as UserAccount & Record<string, unknown>;
  delete (rest as Record<string, unknown>).ebayAccessToken;
  delete (rest as Record<string, unknown>).ebayRefreshToken;
  return rest as Omit<UserAccount, 'password'>;
}
