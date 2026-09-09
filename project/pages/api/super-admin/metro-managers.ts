// Super-admin: list metro managers, and create a new one (manager + their metro
// org + county roster) in a single step. Replaces the manual server-side script.
// Auth: JWT cookie, super_admin only.
import type { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { verifyToken } from '@/services/auth';
import { sendPasswordResetEmail } from '@/services/email';
import crypto from 'crypto';

interface CountyInput {
  name: string;
  tag?: string;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const decoded: any = verifyToken(req);
  if (!decoded) return res.status(401).json({ error: 'Unauthorized' });
  if (decoded.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });

  if (req.method === 'GET') {
    const client = await (databaseService as any).getClient();
    try {
      const result = await client.query(
        `SELECT u.id, u.name, u.email, u.is_active, u.created_at,
                o.name AS metro, o.slug AS metro_slug,
                COALESCE(jsonb_array_length(o.counties), 0) AS county_count
         FROM users u
         LEFT JOIN organizations o ON o.id = u.org_id
         WHERE u.role = 'metro_manager'
         ORDER BY u.created_at ASC`
      );
      return res.status(200).json({ managers: result.rows });
    } catch (error) {
      console.error('[metro-managers] list', error);
      return res.status(500).json({ error: 'Failed to list metro managers', details: error instanceof Error ? error.message : 'Unknown error' });
    } finally {
      client.release();
    }
  }

  if (req.method === 'POST') {
    const { name, email, metroName, counties, pwMethod, password } = req.body || {};
    const cleanName = (name || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanMetro = (metroName || '').trim();
    const method = pwMethod === 'manual' ? 'manual' : 'link';

    if (!cleanName || !cleanEmail || !cleanMetro) {
      return res.status(400).json({ error: 'name, email, and metroName are required.' });
    }
    if (method === 'manual' && (!password || String(password).length < 6)) {
      return res.status(400).json({ error: 'A password of at least 6 characters is required for the manual option.' });
    }

    // Normalise counties → [{name, tag}]
    const roster: CountyInput[] = Array.isArray(counties)
      ? counties
          .map((c: any) =>
            typeof c === 'string'
              ? { name: c.trim() }
              : { name: (c?.name || '').trim(), tag: (c?.tag || '').trim() || undefined }
          )
          .filter((c: CountyInput) => c.name)
      : [];

    try {
      const existing = await databaseService.getUserByEmail(cleanEmail);
      if (existing) {
        return res.status(409).json({ error: 'A user with that email already exists.' });
      }

      // Create (or reuse) the metro's organization, then set its county roster.
      const org = await databaseService.createOrganization(cleanMetro);
      if (roster.length > 0) {
        await databaseService.updateOrgCounties(org.id, roster);
      }

      // For the email-link flow, seed a random password the manager never uses,
      // then send a set-up link so they choose their own.
      const initialPassword =
        method === 'manual' ? String(password) : crypto.randomBytes(24).toString('base64url');

      const created = await databaseService.createUser({
        name: cleanName,
        email: cleanEmail,
        password: initialPassword,
        role: 'metro_manager' as any,
        isActive: true,
        orgId: org.id,
      } as any);

      let emailed = false;
      if (method === 'link') {
        try {
          const token = crypto.randomBytes(32).toString('hex');
          const expires = Date.now() + 3600000; // 1 hour
          await databaseService.createPasswordResetToken(cleanEmail, token, expires);
          await sendPasswordResetEmail(cleanEmail, token);
          emailed = true;
        } catch (e) {
          console.error('[metro-managers] set-up link email failed:', e);
        }
      }

      return res.status(200).json({
        success: true,
        manager: { id: created.id, name: cleanName, email: cleanEmail, metro: org.name },
        counties: roster.length,
        method,
        emailed,
      });
    } catch (error) {
      console.error('[metro-managers] create', error);
      return res.status(500).json({ error: 'Failed to create metro manager', details: error instanceof Error ? error.message : 'Unknown error' });
    }
  }

  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}
