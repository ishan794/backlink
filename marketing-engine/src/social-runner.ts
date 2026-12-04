import { CONFIG } from './config/env.js';

/**
 * Cron entry (every minute, scripts/tenderhub-automation.cron): reconcile
 * today's real TenderHub collection before publishing due targets. Keeping
 * these operations in one ordered pass prevents the two old cron jobs from
 * racing each other at the minute boundary.
 *
 * SOCIAL_PLATFORM splits the pass for the automation containers:
 * - "facebook": daily discovery (which plans every platform) + Facebook posts;
 * - "instagram": Instagram posts only, so Meta's Instagram limits and pauses
 *   never hold up Facebook;
 * - unset/"all": the original combined pass.
 * The engine stays the only process that writes the marketing database.
 */
export type SocialPlatformScope = 'all' | 'facebook' | 'instagram';

export function platformScope(value = process.env.SOCIAL_PLATFORM): SocialPlatformScope {
  const scope = (value || 'all').trim().toLowerCase();
  if (scope === 'all' || scope === 'facebook' || scope === 'instagram') return scope;
  throw new Error(`SOCIAL_PLATFORM must be facebook, instagram or all (got "${value}").`);
}

export async function runSocialPass(request: typeof fetch = fetch, scope: SocialPlatformScope = platformScope()): Promise<void> {
  const headers = { 'x-marketing-key': CONFIG.MARKETING_API_KEY };
  let discoveryError: string | null = null;

  // Discovery is best-effort for this pass. Existing approved/scheduled
  // targets must still be published when TenderHub is temporarily unavailable.
  // It plans every platform, so only one of the split workers runs it.
  if (scope !== 'instagram') try {
    const discovery = await request(`${CONFIG.ENGINE_URL}/api/v1/social/worker/daily-facebook`, {
      // Leave time for the 14-minute publishing request inside cron's
      // 15-minute process limit. Discovery may continue inside the engine;
      // its planner serializes overlapping requests and preserves slots.
      method: 'POST', headers, signal: AbortSignal.timeout(30_000),
    });
    const body = await discovery.json() as any;
    if (!discovery.ok || !body.success) throw new Error(body.error || `Daily social HTTP ${discovery.status}`);
    const { date, discovered, scheduled, alreadyPublished, failed, platformErrors } = body.data;
    console.log(JSON.stringify({ phase: 'discovery', date, discovered, scheduled, alreadyPublished, failed, platformErrors }));
    if (failed) throw new Error(`${failed} daily social target(s) could not be scheduled. See the social console.`);
    if (Object.keys(platformErrors ?? {}).length) throw new Error('Daily social discovery has blocked platform connections. See the social console.');
  } catch (error) {
    discoveryError = error instanceof Error ? error.message : String(error);
    console.error(`[Social] daily discovery failed; continuing with publishing: ${discoveryError}`);
  }

  const query = scope === 'all' ? '' : `?platform=${scope}`;
  const response = await request(`${CONFIG.ENGINE_URL}/api/v1/social/worker/run${query}`, {
    method: 'POST', headers, signal: AbortSignal.timeout(14 * 60 * 1000),
  });
  const body = await response.json() as any;
  if (!response.ok || !body.success) throw new Error(body.error || `Social worker HTTP ${response.status}`);
  const { results, ...summary } = body.data;
  console.log(JSON.stringify({ phase: 'publishing', platform: scope, ...summary, ...(discoveryError ? { discoveryError } : {}), results }));
  // Publish the existing queue first, then let the cron wrapper raise the
  // real incident instead of incorrectly reporting recovery. Only terminal
  // publish failures count: scheduled retries, an empty queue and a provider
  // pause (Meta's Instagram restriction holds the queue; connection health
  // reports it as degraded) are normal passes and exit 0.
  const problems: string[] = [];
  if (summary.failed) problems.push(`${summary.failed} social post(s) failed to publish. See the social console.`);
  if (discoveryError) problems.push(discoveryError);
  if (problems.length) throw new Error(problems.join(' '));
}

if (require.main === module) {
  runSocialPass().catch(error => { console.error(error.message); process.exitCode = 1; });
}
