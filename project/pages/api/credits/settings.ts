import { NextApiRequest, NextApiResponse } from 'next';
import { databaseService } from '@/services/database';
import { requireUser } from '@/services/apiAuth';

// GET: any signed-in user. PUT: super admin only; updatedBy is the session user.
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    if (!requireUser(req, res)) return;
    try {
      // Get credit settings
      const settings = await databaseService.getCreditSettings();
      
      res.status(200).json({ 
        success: true,
        settings 
      });
    } catch (error) {
      console.error('Error getting credit settings:', error);
      res.status(500).json({ 
        error: 'Failed to get credit settings',
        details: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  } else if (req.method === 'PUT') {
    const caller = requireUser(req, res, ['super_admin']);
    if (!caller) return;
    try {
      // updatedBy in the body is still accepted but ignored: the editor is the session user.
      const { settings } = req.body || {};
      const updatedBy = caller.id;

      // Validate input
      if (!settings) {
        return res.status(400).json({
          error: 'Settings are required.'
        });
      }

      // Update credit settings
      const success = await databaseService.updateCreditSettings(settings, updatedBy);
      
      if (success) {
        res.status(200).json({ 
          success: true,
          message: 'Credit settings updated successfully',
          settings 
        });
      } else {
        res.status(400).json({ 
          error: 'Failed to update credit settings' 
        });
      }
    } catch (error) {
      console.error('Error updating credit settings:', error);
      res.status(500).json({ 
        error: 'Failed to update credit settings',
        details: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  } else {
    res.setHeader('Allow', ['GET', 'PUT']);
    res.status(405).end(`Method ${req.method} Not Allowed`);
  }
}
