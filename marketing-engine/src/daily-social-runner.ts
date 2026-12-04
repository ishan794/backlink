import { CONFIG } from "./config/env.js";

/** Reconciles today's Facebook + Instagram schedule, including newly collected tenders. */
async function main(): Promise<void> {
  const response = await fetch(`${CONFIG.ENGINE_URL}/api/v1/social/worker/daily-facebook`, {
    method: "POST", headers: { "x-marketing-key": CONFIG.MARKETING_API_KEY }, signal: AbortSignal.timeout(25 * 60 * 1000),
  });
  const body = await response.json() as any;
  if (!response.ok || !body.success) throw new Error(body.error || `Daily social HTTP ${response.status}`);
  console.log(JSON.stringify(body.data));
  if (body.data.failed) throw new Error(`${body.data.failed} daily social target(s) could not be scheduled. See the social console.`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
