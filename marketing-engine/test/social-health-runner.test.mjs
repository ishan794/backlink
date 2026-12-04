import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { runSocialHealth } from '../dist/social-health-runner.js';

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
const report = (extra = {}) => ({ success: true, data: { checked_at: 'now', connections: {}, failed: false, degraded: false, ...extra } });

test('the health runner never opens the database file itself', () => {
  const source = fs.readFileSync(new URL('../dist/social-health-runner.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /db\/database|sql\.js|accounts\.js/);
});

test('the health runner asks the engine over its authenticated local API', async () => {
  const seen = [];
  await runSocialHealth(async (url, init) => { seen.push({ url, init }); return reply(report({ connections: { facebook: { ok: true, state: 'ok' } } })); });
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/social\/worker\/health$/);
  assert.equal(seen[0].init.method, 'POST');
  assert.ok('x-marketing-key' in seen[0].init.headers);
});

test('failed, degraded and unreachable checks reach cron as failures', async () => {
  await assert.rejects(runSocialHealth(async () => reply(report({ failed: true }))), /failed verification/);
  await assert.rejects(runSocialHealth(async () => reply(report({ degraded: true }))), /paused publishing/);
  await assert.rejects(runSocialHealth(async () => reply({ success: false, error: 'Forbidden' }, 403)), /Forbidden/);
});
