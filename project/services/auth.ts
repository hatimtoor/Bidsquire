
import jwt from 'jsonwebtoken';
import { serialize } from 'cookie';
import { NextApiRequest, NextApiResponse } from 'next';

// Read at call time, never at import: `next build` imports route modules
// without env vars. With no JWT_SECRET, no token can be issued or accepted.
function jwtSecret(): string | undefined {
  return process.env.JWT_SECRET || undefined;
}
const TOKEN_NAME = 'auth_token';
const MAX_AGE = 60 * 60 * 24 * 7; // 7 days

export function setTokenCookie(res: NextApiResponse, token: string) {
  const cookie = serialize(TOKEN_NAME, token, {
    maxAge: MAX_AGE,
    expires: new Date(Date.now() + MAX_AGE * 1000),
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    sameSite: 'lax',
  });

  res.setHeader('Set-Cookie', cookie);
}

export function removeTokenCookie(res: NextApiResponse) {
  const cookie = serialize(TOKEN_NAME, '', {
    maxAge: -1,
    path: '/',
  });

  res.setHeader('Set-Cookie', cookie);
}

export function generateToken(user: any) {
  const secret = jwtSecret();
  if (!secret) {
    throw new Error('JWT_SECRET is not set; refusing to issue a session token');
  }
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      orgId: user.orgId || null,
    },
    secret,
    {
      expiresIn: '7d',
    }
  );
}

export function verifyToken(req: NextApiRequest) {
  const token = req.cookies[TOKEN_NAME];

  const secret = jwtSecret();
  if (!token || !secret) return null;

  try {
    return jwt.verify(token, secret);
  } catch (error) {
    return null;
  }
}
