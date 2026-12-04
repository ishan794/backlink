import { Request, Response } from "express";
import { queryOne, queryAll } from "../db/database.js";
import { MarketingAutomation } from "../services/marketing-automation.js";
import { SocialAccounts } from "../services/social/accounts.js";
import { SocialAutomation } from "../services/social/automation.js";

export class StatsController {
  /** Get overview statistics for the marketing dashboard */
  static async getStats(req: Request, res: Response) {
    try {
      const totalTenders = (await queryOne<{ cnt: number }>("SELECT count(*) as cnt FROM tenders"))?.cnt || 0;
      const totalPosts = (await queryOne<{ cnt: number }>("SELECT count(*) as cnt FROM marketing_posts WHERE status != 'DELETED'"))?.cnt || 0;
      
      const pendingApproval = (await queryOne<{ cnt: number }>(
        "SELECT count(*) as cnt FROM marketing_posts WHERE status IN ('PENDING_APPROVAL', 'EDITED', 'APPROVED')"
      ))?.cnt || 0;

      const published = (await queryOne<{ cnt: number }>(
        "SELECT count(*) as cnt FROM marketing_posts WHERE status = 'PUBLISHED'"
      ))?.cnt || 0;

      const rejected = (await queryOne<{ cnt: number }>(
        "SELECT count(*) as cnt FROM marketing_posts WHERE status = 'REJECTED'"
      ))?.cnt || 0;

      const failed = (await queryOne<{ cnt: number }>(
        "SELECT count(*) as cnt FROM marketing_posts WHERE status IN ('GENERATION_FAILED', 'PUBLISH_FAILED')"
      ))?.cnt || 0;

      const accounts = await SocialAccounts.status() as Record<string, { connected: boolean }>;
      const recentActivity = await queryAll(
        "SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 15"
      );

      res.json({
        success: true,
        data: {
          totalTenders,
          totalPosts,
          pendingApproval,
          published,
          rejected,
          failed,
          recentActivity,
          // Stored connection state only: a stats read never calls a platform.
          facebookConfigured: accounts.facebook.connected,
          tiktokConnected: accounts.tiktok.connected,
          social: await SocialAutomation.summary(),
          automation: await MarketingAutomation.status(),
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}
