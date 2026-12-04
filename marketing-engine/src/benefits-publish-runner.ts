import { CONFIG } from './config/env.js';

/**
 * Cron entry (every minute). Exits non-zero only when the pass recorded a
 * terminal publish failure; scheduled retries, an empty queue and a provider
 * pause (Instagram rows are held, not failed) are normal passes.
 */
export async function runCampaignPublishing(request: typeof fetch = fetch): Promise<void> {
  const response = await request(`${CONFIG.ENGINE_URL}/api/v1/benefits/worker/publish`, {
    method: 'POST', headers: { 'x-marketing-key': CONFIG.MARKETING_API_KEY }, signal: AbortSignal.timeout(14 * 60 * 1000),
  });
  const result = await response.json() as any;
  if (!response.ok || !result.success) throw new Error(result.error || `Campaign publishing worker HTTP ${response.status}`);
  if (result.data.published || result.data.failed || result.data.retrying) console.log(JSON.stringify(result.data));
  if (result.data.failed) throw new Error(`${result.data.failed} campaign post(s) failed to publish. See the campaign console.`);
}

if (require.main === module) {
  runCampaignPublishing().catch(error => { console.error(error.message); process.exitCode = 1; });
}
