import { randomUUID } from 'crypto';
import { queryOne, queryAll, execute } from '../db/database.js';
import { TenderAdapter } from './tender-adapter.js';
import { QueueService } from './queue-service.js';
import { POSTER_TEMPLATE_ID } from './poster-compositor.js';

export interface MarketingJob {
  id: string;
  operation: 'sync' | 'generate';
  running: boolean;
  phase: 'syncing' | 'generating' | 'completed' | 'failed';
  startedAt: string;
  completedAt?: string;
  fetched: number;
  imported: number;
  total: number;
  processed: number;
  generated: number;
  skippedNoImage: number;
  failures: Array<{ tenderId: number; error: string }>;
  error?: string;
}

export class MarketingAutomation {
  private static current: MarketingJob | null = null;

  static async status(): Promise<MarketingJob | null> {
    if (this.current) return this.current;
    const stored = await queryOne<{ value: string }>("SELECT value FROM settings WHERE key = 'automation_job'");
    if (!stored) return null;
    const job = JSON.parse(stored.value) as MarketingJob;
    if (job.running) {
      job.running = false;
      job.phase = 'failed';
      job.error = 'The service restarted before this job finished. Retry the operation; completed drafts are preserved.';
    }
    return job;
  }

  private static async persist(): Promise<void> {
    await execute("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('automation_job', ?, CURRENT_TIMESTAMP)", [JSON.stringify(this.current)]);
  }

  static async start(operation: 'sync' | 'generate', limit: number): Promise<MarketingJob> {
    if (this.current?.running) throw new Error('A marketing job is already running.');
    this.current = {
      id: randomUUID(), operation, running: true, phase: operation === 'sync' ? 'syncing' : 'generating',
      startedAt: new Date().toISOString(), fetched: 0, imported: 0, total: 0, processed: 0, generated: 0, skippedNoImage: 0, failures: [],
    };
    await this.persist();
    const initial = { ...this.current };
    // Accept immediately; browser requests must not wait for dozens of downloads.
    void this.run(operation, limit);
    return initial;
  }

  private static async run(operation: 'sync' | 'generate', limit: number): Promise<void> {
    const job = this.current!;
    try {
      if (operation === 'sync') {
        const sync = await TenderAdapter.syncFromTenderHub(limit);
        job.fetched = sync.fetched;
        job.imported = sync.imported;
      }
      job.phase = 'generating';
      // Full UTC timestamp: never promote a deadline that has already passed today.
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      // The standard poster is drawn from the tender's own details and does not
      // use the notice image. Image-less tenders stay excluded unless staff turn
      // on 'marketing_text_only_posters'; their drafts still await approval.
      const textOnly = /^(?:1|true|on|yes)$/i.test((await queryOne<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'marketing_text_only_posters'"))?.value?.trim() || '');
      job.skippedNoImage = textOnly ? 0 : (await queryOne<{ count: number }>(
        'SELECT COUNT(*) AS count FROM tenders WHERE closing_at > ? AND local_image_path IS NULL AND raw_image_url IS NULL', [now]))?.count || 0;
      const candidates = await queryAll<{ id: number }>(
        `SELECT t.id FROM tenders t
         LEFT JOIN marketing_posts mp ON mp.tender_id = t.id
         LEFT JOIN post_versions pv ON pv.id = mp.active_version_id
         LEFT JOIN generated_posters gp ON gp.id = pv.generated_poster_id
         WHERE t.closing_at > ? AND ${textOnly ? '' : '(t.local_image_path IS NOT NULL OR t.raw_image_url IS NOT NULL) AND'}
           (mp.id IS NULL OR (mp.status = 'PENDING_APPROVAL' AND (gp.template_id IS NULL OR gp.template_id != ?)))
         ORDER BY t.id DESC LIMIT ?`, [now, POSTER_TEMPLATE_ID, limit]);
      job.total = candidates.length;
      await this.persist();
      for (const tender of candidates) {
        try {
          await QueueService.createDraftForTender(tender.id);
          job.generated++;
        } catch (error) {
          job.failures.push({ tenderId: tender.id, error: (error as Error).message });
        }
        job.processed++;
        await this.persist();
      }
      job.phase = 'completed';
    } catch (error) {
      job.phase = 'failed';
      job.error = (error as Error).message;
    } finally {
      job.running = false;
      job.completedAt = new Date().toISOString();
      try { await this.persist(); }
      catch (error) { console.error('[MarketingAutomation] Job state could not be saved:', (error as Error).message); }
    }
  }
}
