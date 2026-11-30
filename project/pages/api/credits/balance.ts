import { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { canManageUser, isSuperAdmin, requireUser } from '@/services/apiAuth';

// Signed-in only. A super admin may read anyone's balance; everyone else only
// their own, or that of a user in their own org.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    const caller = requireUser(req, res);
    if (!caller) return;
    try {
      const { userId } = req.query;

      if (!userId || typeof userId !== 'string') {
        return res.status(400).json({
          error: 'User ID is required.'
        });
      }

      if (!isSuperAdmin(caller) && userId !== caller.id) {
        const target = await databaseService.getUserById(userId);
        if (!target || !canManageUser(caller, target)) {
          return res.status(403).json({ error: 'You do not have permission to do this' });
        }
      }

      // Get user credits
      // Get user credits
      const credits = await databaseService.getUserCredits(userId);
      const settings = await databaseService.getCreditSettings();

      if (credits) {
        const isLowBalance = credits.current_credits <= 10;
        res.status(200).json({
          success: true,
          credits: {
            currentCredits: credits.current_credits,
            totalPurchased: credits.total_purchased,
            isLowBalance,
            itemFetchCost: settings.item_fetch_cost,
            research2Cost: settings.research2_stage_cost ?? settings.research2_cost
          }
        });
      } else {
        res.status(404).json({
          error: 'User credits not found'
        });
      }
    } catch (error) {
      console.error('Error getting credit balance:', error);
      res.status(500).json({
        error: 'Failed to get credit balance',
        details: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  } else {
    res.setHeader('Allow', ['GET']);
    res.status(405).end(`Method ${req.method} Not Allowed`);
  }
}
