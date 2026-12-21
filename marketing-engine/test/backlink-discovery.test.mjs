import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);

async function exercise(databasePath) {
  const assert = require('node:assert/strict');
  process.env.DATABASE_PATH = databasePath;
  process.env.BACKLINK_DISCOVERY_MAX = '5';
  const { BacklinkRegistry } = require('./dist/services/backlinks/registry.js');
  const { discoverFreeSites, runDiscoveryIfDue, discoveryStatus } = require('./dist/services/backlinks/discovery.js');
  const { execute } = require('./dist/db/database.js');
  const { finalVerification } = require('./dist/services/backlinks/worker.js');
  const now = new Date();
  const lastChecked = now.toISOString().slice(0, 10);
  const row = (id, overrides = {}, url = `https://${id}.example.org/submit`) => ({
    id, name: id, url, myAttempt: { status: 'published' },
    facts: {
      state: 'live', format: 'directory', lastChecked,
      cost: { free: 'free' },
      accepts: { products: ['saas'], stage: 'released', audience: 'any', region: { scope: 'global' } },
      requirements: { account: 'no', captcha: 'no', badge: 'no' },
      ...overrides,
    },
  });
  const entries = [
    row('known'), row('aaa-parked'), row('allowed'), row('duplicate', {}, 'https://www.allowed.example.org/other'),
    row('paid', { cost: { free: 'paid-only' } }),
    row('captcha', { requirements: { captcha: 'required' } }),
    row('badge', { requirements: { captcha: 'no', badge: 'alternative' } }),
    row('restricted-region', { accepts: { products: 'any', audience: 'any', stage: 'any', region: { scope: 'limited', areas: ['US'] } } }),
    row('private', {}, 'https://127.0.0.1/submit'),
    row('insecure', {}, 'http://insecure.example.org/submit'),
    ...Array.from({ length: 7 }, (_, index) => row(`extra-${index}`)),
  ];
  const axios = require('axios');
  const realGet = axios.get;
  let calls = 0;
  const probed = [];
  axios.get = async (url, options) => {
    if(url.endsWith('/robots.txt'))return {status:404,data:''};
    // Liveness check of a candidate website before it is added.
    if (url !== 'https://submitmystartup.com/api/v1/directories.json') {
      probed.push(url);
      return { status: 200, data: url.includes('aaa-parked') ? '<html>This domain is for sale</html>' : '<html><body>Submit your site</body></html>' };
    }
    calls++;
    assert.equal(options.maxRedirects, 0);
    return { status: 200, data: JSON.stringify({ schema: 'submitmystartup-api/v1', directories: entries }) };
  };
  try {
    const existing = await BacklinkRegistry.create({ name: 'Staff Name', url: 'https://known.example.org/', notes: 'Staff notes' }, 'tester');
    const [first, concurrent] = await Promise.all([discoverFreeSites('tester', now), discoverFreeSites('tester', now)]);
    assert.deepEqual(first, concurrent);
    assert.equal(first.added.length, 5);
    assert.equal(first.inactive, 1, 'a parked domain is never added');
    assert.ok(probed.length >= 6, 'every new candidate is checked for being online');
    assert.equal(calls, 1);
    assert.equal(await runDiscoveryIfDue(now), undefined);
    const sites = await BacklinkRegistry.list();
    assert.equal(sites.length, 6);
    assert.equal((await BacklinkRegistry.get(existing.id)).notes, 'Staff notes');
    const allowed = sites.find(site => site.domain === 'allowed.example.org');
    assert.equal(allowed.automation_policy, 'manual');
    assert.equal(allowed.requires_approval, true);
    assert.match(allowed.notes, /submitmystartup\.com\/#site-allowed/);
    const status = await discoveryStatus();
    assert.equal(status.runs.length, 1);
    assert.equal(status.runs[0].status, 'done');
    assert.equal(status.runs[0].added, 5);
    assert.ok(status.runs[0].already_known >= 1);
    assert.equal(status.candidates.length, 5);
    assert.ok(status.candidates.every(c => c.stage === 'added' && c.run_id === status.runs[0].id && !c.automated));
    assert.equal(status.summary.waiting_check, 5);
    assert.ok(sites.every(site => !['paid', 'captcha', 'badge', 'restricted-region', 'private', 'insecure'].includes(site.name)));
    await execute("UPDATE backlink_discovery_candidates SET verdict = 'blocked', verdict_reason = 'Terms forbid bots.' WHERE site_id = ?", [allowed.id]);
    await assert.rejects(BacklinkRegistry.setAutomationPolicy(allowed.id, 'api', 'devto', true, 'staff#1'), /finder has not cleared/);
    const blockedChecks = await finalVerification(await BacklinkRegistry.get(allowed.id), { status: 'APPROVED', title: 'Test', description: 'Test', target_url: 'https://tenderhub.lk/' }, 'test');
    assert.equal(blockedChecks.at(-1).name, 'finder_verdict');
    assert.equal(blockedChecks.at(-1).ok, false);
    await execute("UPDATE backlink_discovery_candidates SET verdict = 'ready_to_map', verdict_reason = 'Clean free form.' WHERE site_id = ?", [allowed.id]);
    await BacklinkRegistry.setAutomationPolicy(allowed.id, 'api', 'devto', true, 'staff#1');
    await execute("UPDATE backlink_discovery_candidates SET verdict = 'blocked', verdict_reason = 'Terms changed.' WHERE site_id = ?", [allowed.id]);
    const paused = await discoveryStatus();
    const candidate = paused.candidates.find(c => c.site_id === allowed.id);
    assert.equal(candidate.automated, false);
    assert.equal(candidate.automation_suspended, true);
    assert.equal(paused.summary.automated, 0);
  } finally {
    axios.get = realGet;
  }
}

test('discovery saves eligible free sites as manual candidates without editing existing sites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'backlink-discovery-'));
  try {
    const script = `(${exercise.toString()})(${JSON.stringify(path.join(dir, 'backlinks.sqlite'))})` +
      '.then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); })';
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('candidate check rejects signup, mailto and anti-spam forms', () => {
  const { verdictFor } = require('../dist/services/backlinks/discovery.js');
  const fields = ['website URL', 'Website name', 'Description'].map(label => ({ visible: true, label }));
  const form = (action, button, text = '') => ({ challenge: 'none', text, forms: [{ action, fields, submit: [{ text: button }] }] });
  const terms = { challenge: 'none', flags: [], text: 'Submit your website for free.' };
  assert.equal(verdictFor(form('https://example.org/submit', 'Submit website'), terms).verdict, 'ready_to_map');
  assert.equal(verdictFor(form('mailto:team@example.org', 'Submit website'), terms).verdict, 'needs_review');
  assert.equal(verdictFor(form('https://example.org/register', 'Sign up'), terms).verdict, 'needs_review');
  assert.equal(verdictFor(form('https://example.org/submit', 'Submit website', 'Quick check: 8 + 6 = ? Helps us block spam'), terms).verdict, 'blocked');
  assert.equal(verdictFor(form('https://example.org/submit', 'Submit website'), { ...terms, flags: [{ flag: 'paid' }], text: 'Premium upgrades cost $19.' }).verdict, 'needs_review');
  assert.equal(verdictFor(form('https://example.org/submit', 'Submit website'), { ...terms, flags: [{ flag: 'paid' }], text: 'No free listing. Submission requires a payment.' }).verdict, 'blocked');
});
