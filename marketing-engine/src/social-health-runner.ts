import { CONFIG } from "./config/env.js";

/**
 * Cron entry (every 15 minutes, scripts/tenderhub-automation.cron). The check
 * runs inside the engine over its authenticated local API: this process never
 * opens the database file, so it cannot overwrite token refreshes or publish
 * records held by the server's in-memory copy.
 *
 * Exits non-zero (one automation incident, re-alerted at most hourly) when a
 * connection has failed or is degraded, including a provider-side publishing
 * pause such as Meta's Instagram activity restriction.
 */
export async function runSocialHealth(request: typeof fetch = fetch): Promise<void> {
  const response = await request(`${CONFIG.ENGINE_URL}/api/v1/social/worker/health`, {
    // Inside the cron's 120-second limit.
    method: "POST", headers: { "x-marketing-key": CONFIG.MARKETING_API_KEY }, signal: AbortSignal.timeout(100_000),
  });
  const body = await response.json() as any;
  if (!response.ok || !body.success) throw new Error(body.error || `Social health HTTP ${response.status}`);
  const { checked_at, connections, failed, degraded } = body.data;
  console.log(JSON.stringify({ checked_at, connections }));
  if (failed) throw new Error("A social connection failed verification. See the social console.");
  if (degraded) throw new Error("Social publishing is degraded: a provider has paused publishing. See the social console.");
}

if (require.main === module) {
  runSocialHealth().catch(error => { console.error(error.message); process.exitCode = 1; });
}
