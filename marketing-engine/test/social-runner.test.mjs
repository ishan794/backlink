import assert from 'node:assert/strict';
import test from 'node:test';
import { runSocialPass } from '../dist/social-runner.js';

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
const published = { success: true, data: { claimed: 1, published: 1, failed: 0, results: [] } };

test('social pass reconciles before publishing and fits the cron timeout', async t => {
  const phases = [], timeouts = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return timeout(ms); });
  await runSocialPass(async url => {
    phases.push(url.split('/').at(-1));
    return reply(phases.length === 1 ? { success: true, data: { failed: 0 } } : published);
  });
  assert.deepEqual(phases, ['daily-facebook', 'run']);
  assert.ok(timeouts.reduce((sum, ms) => sum + ms, 0) < 900_000);
});

for (const failure of ['timeout', 'http', 'preparation', 'connection']) {
  test(`discovery ${failure} failure still drains the queue and reports failure to cron`, async () => {
    let calls = 0;
    await assert.rejects(runSocialPass(async () => {
      if (++calls === 2) return reply(published);
      if (failure === 'timeout') throw new DOMException('Discovery timed out', 'TimeoutError');
      if (failure === 'http') return reply({ success: false, error: 'Discovery unavailable' }, 503);
      if (failure === 'preparation') return reply({ success: true, data: { failed: 2 } });
      return reply({ success: true, data: { failed: 0, platformErrors: { instagram: 'Connection required' } } });
    }));
    assert.equal(calls, 2, 'publishing must run even when discovery fails');
  });
}

test('publishing failure reaches cron even after successful discovery', async () => {
  let calls = 0;
  await assert.rejects(runSocialPass(async () => ++calls === 1
    ? reply({ success: true, data: { failed: 0 } })
    : reply({ success: false, error: 'Worker unavailable' }, 503)), /Worker unavailable/);
});

const pass = data => { let calls = 0; return async () => ++calls === 1 ? reply({ success: true, data: { failed: 0 } }) : reply({ success: true, data }); };

test('a pass with terminally failed publications reaches cron as a failure', async () => {
  await assert.rejects(runSocialPass(pass({ claimed: 2, published: 1, failed: 1, retrying: 0, results: [] })), /1 social post\(s\) failed to publish/);
});

test('nothing due, scheduled retries and a provider pause are normal passes', async () => {
  await runSocialPass(pass({ claimed: 0, published: 0, failed: 0, retrying: 0, results: [] }));
  await runSocialPass(pass({ claimed: 1, published: 0, failed: 0, retrying: 1, results: [{ outcome: 'retry_scheduled' }] }));
  await runSocialPass(pass({ claimed: 1, published: 0, failed: 0, retrying: 0, results: [{ outcome: 'provider_paused' }] }));
});

test('campaign publishing exits non-zero only for terminal failures', async () => {
  const { runCampaignPublishing } = await import('../dist/benefits-publish-runner.js');
  const worker = data => async () => reply({ success: true, data });
  await assert.rejects(runCampaignPublishing(worker({ published: 0, failed: 2, retrying: 0 })), /2 campaign post\(s\) failed/);
  await runCampaignPublishing(worker({ published: 0, failed: 0, retrying: 0 }));
  await runCampaignPublishing(worker({ published: 0, failed: 0, retrying: 1 }));
  await assert.rejects(runCampaignPublishing(async () => reply({ success: false, error: 'Forbidden' }, 403)), /Forbidden/);
});

test('instagram worker skips discovery and asks only for Instagram posts', async () => {
  const urls = [];
  await runSocialPass(async url => { urls.push(url); return reply(published); }, 'instagram');
  assert.equal(urls.length, 1, 'discovery plans every platform and belongs to the Facebook worker');
  assert.match(urls[0], /\/social\/worker\/run\?platform=instagram$/);
});

test('facebook worker runs discovery, then asks for non-Instagram posts', async () => {
  const urls = [];
  await runSocialPass(async url => { urls.push(url); return reply(urls.length === 1 ? { success: true, data: { failed: 0 } } : published); }, 'facebook');
  assert.deepEqual(urls.map(u => u.split('/').at(-1)), ['daily-facebook', 'run?platform=facebook']);
});

test('combined pass is unchanged when no platform is set', async () => {
  const urls = [];
  await runSocialPass(async url => { urls.push(url); return reply(urls.length === 1 ? { success: true, data: { failed: 0 } } : published); }, 'all');
  assert.ok(urls[1].endsWith('/social/worker/run'));
});

test('an unknown SOCIAL_PLATFORM is rejected', async () => {
  const { platformScope } = await import('../dist/social-runner.js');
  assert.equal(platformScope(undefined), 'all');
  assert.equal(platformScope(' Instagram '), 'instagram');
  assert.throws(() => platformScope('tiktok'), /SOCIAL_PLATFORM/);
});
