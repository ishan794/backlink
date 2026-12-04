import { CONFIG } from './config/env.js';

async function request(path: string, method = 'GET'): Promise<any> {
  const response = await fetch(`${CONFIG.ENGINE_URL}/api/v1${path}`, {
    method, headers: { 'x-marketing-key': CONFIG.MARKETING_API_KEY },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json() as any;
  if (!response.ok || !body.success) throw new Error(body.error || `Marketing HTTP ${response.status}`);
  return body;
}

async function main(): Promise<void> {
  const existing = (await request('/stats')).data.automation;
  if (existing?.running) {
    console.log('Marketing job already running; skipping scheduled duplicate.');
    return;
  }
  const initial = (await request('/ingest/sync-existing?limit=100', 'POST')).job;
  const deadline = Date.now() + 840000;
  let pollFailures = 0;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    let job;
    try {
      job = (await request('/stats')).data.automation;
      pollFailures = 0;
    } catch (error) {
      // Poster rendering can briefly stall the engine; one missed status poll is
      // not a failed job. Only a sustained outage is reported to the owner.
      if (++pollFailures >= 5) throw error;
      continue;
    }
    if (job?.id !== initial.id) throw new Error('Marketing job changed before completion.');
    if (!job.running) {
      console.log(JSON.stringify(job));
      if (job.phase === 'failed' || job.failures?.length) throw new Error(job.error || `${job.failures.length} draft generation failure(s).`);
      return;
    }
  }
  throw new Error('Marketing job exceeded 14 minutes; inspect admin job status.');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
