import fs from 'fs';
import { CONFIG } from '../config/env.js';
import { execute, queryAll, queryOne } from '../db/database.js';
import { enforceTenderHubBranding } from './marketing-brand.js';
import { FacebookApi } from './social/facebook-api.js';
import { InstagramApi } from './social/instagram-api.js';
import { SocialAccounts } from './social/accounts.js';
import { PlatformError } from './social/platform-error.js';

const sqlTime = (date = new Date()) => date.toISOString().slice(0, 19).replace('T', ' ');
const expired = (value: string | null) => !!value && Date.parse(value.replace(' ', 'T') + 'Z') <= Date.now();
const audit = (id: number, action: string, data: object) => execute(
  'INSERT INTO audit_logs (entity_type, entity_id, action, actor, payload_json) VALUES (?, ?, ?, ?, ?)',
  ['benefit_publication', String(id), action, 'SYSTEM_WORKER', JSON.stringify(data)]);

/** Uses the existing account vault and provider adapters; tender scheduling is untouched. */
export class BenefitPublisher {
  private static chain: Promise<unknown> = Promise.resolve();

  static wake() { void this.runDue().catch(error => console.error('[BenefitPublisher]', (error as Error).message)); }

  static runDue(): Promise<{ published: number; failed: number; retrying: number }> {
    const run = this.chain.then(() => this.pass());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private static async pass() {
    const report = { published: 0, failed: 0, retrying: 0 };
    // An interrupted publish has an unknown remote outcome. Never resend it automatically.
    const stale = await queryAll<any>("SELECT id FROM benefit_publications WHERE status = 'PUBLISHING' AND claimed_at <= ?",
      [sqlTime(new Date(Date.now() - 10 * 60_000))]);
    for (const row of stale) {
      await execute("UPDATE benefit_publications SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'PUBLISHING'",
        ['Publishing was interrupted. Check the social account before retrying.', row.id]);
      await audit(row.id, 'PUBLISH_OUTCOME_UNKNOWN', {});
      report.failed++;
    }
    const instagramPause = await SocialAccounts.providerPause('instagram');
    const due = await queryAll<any>(`SELECT bp.*, bc.caption, bc.cta_url, bc.poster_path, bc.status AS campaign_status,
        cl.status AS claim_status, cl.expires_at
      FROM benefit_publications bp
      JOIN benefit_campaigns bc ON bc.id = bp.campaign_id
      JOIN benefit_claims cl ON cl.id = bc.claim_id
      WHERE bp.status = 'SCHEDULED' AND COALESCE(bp.next_attempt_at, bp.scheduled_at) <= ? ${instagramPause ? "AND bp.platform != 'instagram'" : ''}
      ORDER BY bp.scheduled_at, bp.id LIMIT 10`, [sqlTime()]);
    for (const row of due) {
      if (row.platform === 'instagram' && await SocialAccounts.providerPause('instagram')) continue;
      const claim = await execute("UPDATE benefit_publications SET status = 'PUBLISHING', claimed_at = ?, attempt_count = attempt_count + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'SCHEDULED'",
        [sqlTime(), row.id]);
      if (!claim.changes) continue;
      try {
        if (row.campaign_status !== 'APPROVED' || row.claim_status !== 'VERIFIED' || expired(row.expires_at))
          throw new PlatformError('Campaign approval or verified claim is no longer valid.');
        if (!row.poster_path || !fs.existsSync(row.poster_path)) throw new PlatformError('Campaign poster is missing.');
        if (!(await SocialAccounts.publishingEnabled(row.platform))) throw new PlatformError(`${row.platform} publishing is disabled.`);
        // Same TenderHub-only brand filter as tender posts; applied to the outgoing
        // text so the approved caption (which must quote its verified claim) is unchanged.
        const caption = enforceTenderHubBranding({ caption: row.caption }, row.cta_url).caption!;
        let externalId: string;
        let url: string | null;
        if (row.platform === 'facebook') {
          const creds = await SocialAccounts.facebookCredentials();
          const result = await FacebookApi.publishPhoto(creds.pageId, creds.pageToken, caption, row.poster_path);
          externalId = result.postId;
          url = result.permalink || `https://www.facebook.com/${result.postId}`;
        } else if (row.platform === 'instagram') {
          const creds = await SocialAccounts.instagramCredentials();
          const imageUrl = `${CONFIG.SOCIAL_MEDIA_PUBLIC_BASE}/benefit-${row.campaign_id}.jpg`;
          const result = await InstagramApi.publishPhoto(creds.userId, creds.token, imageUrl, caption.slice(0, 2200), 2000, creds.authMode);
          externalId = result.mediaId;
          url = result.permalink;
        } else throw new PlatformError('Unsupported campaign platform.');
        await execute(`UPDATE benefit_publications SET status = 'PUBLISHED', external_post_id = ?, post_url = ?, published_at = ?,
          next_attempt_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [externalId, url, sqlTime(), row.id]);
        await audit(row.id, 'PUBLISHED', { externalId, url });
        if (row.platform !== 'instagram') await SocialAccounts.clearProviderPause(row.platform);
        report.published++;
      } catch (error) {
        const pe = error instanceof PlatformError ? error : new PlatformError((error as Error)?.message || 'Publishing failed.');
        const message = pe.message.slice(0, 500);
        const metaError = pe.diagnostic?.meta_error as Record<string, unknown> | undefined;
        const activityRestricted = row.platform === 'instagram' && ((Number(metaError?.code) === 4 && Number(metaError?.error_subcode) === 2207051)
          || /(?:code\s*4\s*\/\s*2207051|activity restriction|restrict certain activity)/i.test(pe.message));
        if (activityRestricted) {
          const pause = await SocialAccounts.pauseInstagramActivity(pe.message);
          await execute("UPDATE benefit_publications SET status = 'SCHEDULED', next_attempt_at = NULL, attempt_count = MAX(attempt_count - 1, 0), last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [pause.reason, row.id]);
          await audit(row.id, 'INSTAGRAM_PUBLISHING_PAUSED', { reason: pause.reason });
        } else if (pe.retryable && !pe.authInvalid && row.attempt_count + 1 < 3) {
          const next = sqlTime(new Date(Date.now() + 10 * 60_000 * (row.attempt_count + 1)));
          await execute("UPDATE benefit_publications SET status = 'SCHEDULED', next_attempt_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            [next, message, row.id]);
          await audit(row.id, 'RETRY_SCHEDULED', { next, error: message });
          report.retrying++;
        } else {
          await execute("UPDATE benefit_publications SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [message, row.id]);
          await audit(row.id, 'PUBLISH_FAILED', { error: message });
          report.failed++;
        }
      }
    }
    return report;
  }
}
