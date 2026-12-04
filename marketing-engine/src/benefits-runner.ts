import { CONFIG } from './config/env.js';

async function main() {
  const response = await fetch(`${CONFIG.ENGINE_URL}/api/v1/benefits/worker/run`, {
    method: 'POST', headers: { 'x-marketing-key': CONFIG.MARKETING_API_KEY }, signal: AbortSignal.timeout(14 * 60 * 1000),
  });
  const result = await response.json() as any;
  if (!response.ok || !result.success) throw new Error(result.error || `Benefits worker HTTP ${response.status}`);
  if (result.data.draftId) console.log(JSON.stringify(result.data));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
