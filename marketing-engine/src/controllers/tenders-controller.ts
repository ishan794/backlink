import { Request, Response } from "express";
import { queryOne, queryAll, execute } from "../db/database.js";
import { TenderAdapter } from "../services/tender-adapter.js";
import { QueueService } from "../services/queue-service.js";
import { MarketingAutomation } from "../services/marketing-automation.js";

export class TendersController {
  /** List all ingested tenders */
  static async getTenders(req: Request, res: Response) {
    try {
      const tenders = await queryAll(
        `SELECT t.*, mp.id as post_id, mp.status as post_status
         FROM tenders t
         LEFT JOIN marketing_posts mp ON t.id = mp.tender_id AND mp.status != 'DELETED'
         ORDER BY CASE WHEN t.closing_at > datetime('now') THEN 0 ELSE 1 END, t.id DESC
         LIMIT 100`
      );
      res.json({ success: true, data: tenders });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Ingest a single tender (from webhook or manual input) */
  static async ingestTender(req: Request, res: Response) {
    try {
      const input = req.body;
      if (!input.title || !input.source_id) {
        return res.status(400).json({ success: false, error: "Missing required fields (title, source_id)" });
      }

      const { id, isNew } = await TenderAdapter.ingestTender(input);

      // Automatically generate draft if requested
      if (req.body.auto_generate !== false) {
        await QueueService.createDraftForTender(id);
      }

      res.json({ success: true, tenderId: id, isNew });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Generate marketing draft for an existing tender */
  static async generateDraft(req: Request, res: Response) {
    try {
      const idParam = req.params.id;
      const tenderId = parseInt(Array.isArray(idParam) ? idParam[0] : idParam, 10);
      if (!Number.isInteger(tenderId) || tenderId <= 0) {
        return res.status(400).json({ success: false, error: "Invalid tender ID" });
      }
      if ((await MarketingAutomation.status())?.running) {
        return res.status(409).json({ success: false, error: 'A marketing batch is running. Wait for it to finish before generating individual drafts.' });
      }

      const tender = await queryOne("SELECT id FROM tenders WHERE id = ?", [tenderId]);
      if (!tender) {
        return res.status(404).json({ success: false, error: "Tender not found" });
      }

      const { templateId } = req.body;

      const draft = await QueueService.createDraftForTender(tenderId, templateId);
      res.json({ success: true, ...draft });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /** Sync existing live notices from TenderHub.lk */
  static async syncFromTenderHub(req: Request, res: Response) {
    return TendersController.startJob(req, res, 'sync');
  }

  /** Generate marketing posts for all active, non-expired tenders */
  static async generateActiveDrafts(req: Request, res: Response) {
    return TendersController.startJob(req, res, 'generate');
  }

  private static async startJob(req: Request, res: Response, operation: 'sync' | 'generate') {
    try {
      const limit = Number(req.query.limit ?? (operation === 'sync' ? 100 : 50));
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return res.status(422).json({ success: false, error: 'limit must be an integer from 1 to 100.' });
      }
      const status = await MarketingAutomation.status();
      if (status?.running) return res.status(409).json({ success: false, error: 'A marketing job is already running.', job: status });
      const job = await MarketingAutomation.start(operation, limit);
      res.status(202).json({ success: true, queued: true, job });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}
