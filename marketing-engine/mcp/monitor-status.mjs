// Only fixed names, counts, booleans and timestamps leave this boundary.
// Page text, log messages, email, account names and submission URLs stay out.
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const time = t => {
  if (!t) return null;
  const date = new Date(typeof t === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(t) ? t.replace(' ', 'T') + 'Z' : t);
  return Number.isFinite(+date) ? date.toISOString() : null;
};
const steps = new Set(['backup','search','catalog','discovery','browser_check','check_candidates',
  'configure','schedule','brands','link_checks','report','advice','health','discover','quality',
  'generate','publish-api','publish-browser','verify']);
const alerts = new Set(['scheduler','cycles','backup','monitor','supply']);
const stage = name => steps.has(name) ? name : 'unknown';

export async function monitorStatus(get, now = Date.now()) {
  const summary = await get('/summary');
  if (!['live','test'].includes(summary?.mode) || !summary.sites || !summary.publications)
    throw Error('Invalid summary');
  const pub = summary.publications;
  const status = {
    at: new Date(now).toISOString(), mode: summary.mode,
    sites: count(summary.sites.enabled), published: count(pub.published),
    pending: count(pub.pending), failed: count(pub.failed), review: count(pub.needs_attention),
    human: count(summary.logins?.needs_human), mailboxes: count(summary.mailboxes?.connected),
    egress: summary.network?.last_check ? Boolean(summary.network.last_check.ok) : null,
    alerts: [], failedSteps: [],
  };
  if (summary.scheduler) {
    const s = summary.scheduler;
    if (!Array.isArray(s.jobs) || typeof s.enabled !== 'boolean') throw Error('Invalid scheduler');
    const active = s.enabled && !s.stopped;
    const failed = s.jobs.filter(j => j.outcome === 'failed').sort((a,b) => count(b.failures)-count(a.failures));
    status.failedSteps = failed.map(j => stage(j.name));
    status.repeated = failed.filter(j => count(j.failures) >= 2).map(j => stage(j.name));
    if (active && (!s.heartbeat || now - s.heartbeat > 180000)) status.alerts.push('scheduler');
    return { ...status, engine: 'scheduler', active, stopped: !!s.stopped, heartbeat: time(s.heartbeat),
      jobs: s.jobs.length, running: !!s.running, failures: Math.max(0,...failed.map(j => count(j.failures))) };
  }

  const [autonomy, schedule, growth] = await Promise.all([get('/autonomy'),get('/schedule'),get('/growth?limit=1')]);
  const s = autonomy?.state;
  if (typeof s?.active !== 'boolean' || typeof schedule?.enabled !== 'boolean' || !Array.isArray(growth?.alerts))
    throw Error('Incomplete dashboard');
  const last = autonomy.runs?.[0];
  const next = time(s.next_cycle_at);
  const running = last?.status === 'running';
  status.alerts = growth.alerts.map(a => a.code).filter(code => alerts.has(code));
  if (s.active && (running ? now - Date.parse(time(last.started_at)) > 45*60000 :
      next && now - Date.parse(next) > 20*60000)) status.alerts.push('scheduler');
  status.alerts = [...new Set(status.alerts)].sort();
  if (s.consecutive_failures > 0) {
    const failed = autonomy.runs?.find(r => ['failed','partial'].includes(r.status));
    status.failedSteps = [...new Set((failed?.errors || []).map(e => stage(String(e).split(':')[0])))];
  }
  return { ...status, engine:'brands', active:s.active, stopped:!!s.emergency_stop,
    running, failures:count(s.consecutive_failures), lastCycle:time(s.last_cycle_at), nextCycle:next,
    scheduled:schedule.enabled, nextPost:time(schedule.next_run_at), eligible:count(schedule.today_counts?.websites_remaining),
    queued:count(schedule.today_counts?.queued), todayFailed:count(schedule.today_counts?.failed),
    waitingApproval:count(schedule.today_counts?.waiting_approval), verified:count(growth.daily?.verified) };
}
