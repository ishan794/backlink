import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const axios = require('axios');
const { CONFIG } = require('../dist/config/env.js');
const { publisherFor, PublishError, requiresSiteCredential, allowsOnlyOneListing } = require('../dist/services/backlinks/publishers.js');

const site = {
  id: 1,
  domain: 'curlship.com',
  automation_policy: 'api',
  publishing_capability: 'api:curlship',
  publish_config_json: JSON.stringify({ contact_email: 'public@example.com', tier: 'gold' }),
};
const ctx = {
  site,
  content: { target_url: 'https://tenderhub.lk/?utm_source=curlship.com' },
  secret: null,
  mode: 'live',
};
const publisher = publisherFor(site);

function live(t) {
  const previousMode = CONFIG.BACKLINK_MODE;
  CONFIG.BACKLINK_MODE = 'live';
  t.after(() => { CONFIG.BACKLINK_MODE = previousMode; });
}

test('publisher requirements preserve API and browser credential rules', () => {
  assert.equal(requiresSiteCredential(site), false);
  assert.equal(allowsOnlyOneListing(site), true);
  for (const name of ['devto', 'hashnode']) {
    const apiSite = { automation_policy: 'api', publishing_capability: 'api:' + name };
    assert.equal(requiresSiteCredential(apiSite), true);
    assert.equal(allowsOnlyOneListing(apiSite), false);
  }
  const browser = (cfg) => ({ automation_policy: 'browser_permitted', publish_config_json: JSON.stringify(cfg) });
  assert.equal(requiresSiteCredential(browser({})), true);
  assert.equal(requiresSiteCredential(browser({ no_login: true })), false);
  assert.equal(requiresSiteCredential(browser({ no_login: true, fields: { '#name': 'profile.name' } })), true);
  assert.equal(requiresSiteCredential(browser({ no_login: true, steps: [{ action: 'type', value: 'account.email' }] })), true);
  assert.equal(requiresSiteCredential(browser({ no_login: true, creates_account: true })), true);
  assert.equal(allowsOnlyOneListing(browser({})), true);
  assert.equal(allowsOnlyOneListing(browser({ one_listing: false })), false);
  assert.throws(() => publisherFor({ ...site, domain: 'example.net' }), /Unknown API publisher/);
});

test('CurlShip preflight detects an existing listing even with a path on the same domain', async (t) => {
  const post = t.mock.method(axios, 'post', async () => assert.fail('preflight must not POST'));
  t.mock.method(axios, 'get', async (url, options) => {
    assert.equal(url, 'https://curlship.com/api/listings');
    assert.equal(options.params.q, 'tenderhub.lk');
    assert.equal(options.maxRedirects, 0);
    return { status: 200, data: { ok: true, listings: [{ url: 'http://www.tenderhub.lk/profile' }] } };
  });
  await assert.rejects(publisher.preflight(ctx), /already exists/);
  assert.equal(post.mock.callCount(), 0);
});

test('CurlShip dry run writes a free, redacted payload without posting', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'curlship-test-'));
  const previousDir = CONFIG.BACKLINK_ARTIFACTS_DIR;
  CONFIG.BACKLINK_ARTIFACTS_DIR = directory;
  t.after(() => {
    CONFIG.BACKLINK_ARTIFACTS_DIR = previousDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const post = t.mock.method(axios, 'post', async () => assert.fail('dry run must not POST'));
  const result = await publisher.publish({ ...ctx, mode: 'test' });
  assert.equal(result.status, 'DRY_RUN');
  assert.deepEqual(JSON.parse(fs.readFileSync(result.artifactPath, 'utf8')), {
    url: 'https://tenderhub.lk/',
    email: '[redacted]',
  });
  assert.equal(post.mock.callCount(), 0);
});

test('CurlShip submits only free fields and verifies the live link on its own public page', async (t) => {
  live(t);
  const post = t.mock.method(axios, 'post', async (url, payload, options) => {
    assert.equal(url, 'https://curlship.com/api/submit');
    assert.deepEqual(payload, { url: 'https://tenderhub.lk/', email: 'public@example.com' });
    assert.equal(options.maxRedirects, 0);
    return {
      status: 201,
      data: { ok: true, listing: { id: 42, tier: 'free', url: payload.url }, live_url: 'https://unexpected.example/unsafe' },
    };
  });
  t.mock.method(axios, 'get', async (url, options) => {
    assert.equal(url, 'https://curlship.com/l/42');
    assert.equal(options.maxRedirects, 0);
    return { status: 200, data: '<a href="https://tenderhub.lk/?ref=curlship" rel="nofollow">TenderHub</a>' };
  });
  assert.deepEqual(await publisher.publish(ctx), {
    status: 'PUBLISHED',
    liveUrl: 'https://curlship.com/l/42',
    externalId: '42',
    detail: 'Published and verified through the free CurlShip listing path.',
  });
  assert.equal(post.mock.callCount(), 1);
});

test('CurlShip does not retry ambiguous writes or expose untrusted response content', async (t) => {
  live(t);
  const post = t.mock.method(axios, 'post', async () => {
    throw new Error('request timed out: public@example.com');
  });
  await assert.rejects(publisher.publish(ctx), error =>
    error instanceof PublishError && error.ambiguous && !error.retryable && !error.message.includes('public@example.com'));
  assert.equal(post.mock.callCount(), 1);
  post.mock.mockImplementation(async () => ({ status: 200, data: { message: 'public@example.com' } }));
  await assert.rejects(publisher.publish(ctx), error =>
    error instanceof PublishError && error.needsHuman && !error.retryable && !error.message.includes('public@example.com'));
  post.mock.mockImplementation(async () => ({
    status: 201,
    data: { ok: true, listing: { id: 42, tier: 'free', url: 'https://tenderhub.lk/' } },
  }));
  t.mock.method(axios, 'get', async () => ({
    status: 200,
    data: '<a href="https://unexpected.example/redirect?to=https%3A%2F%2Ftenderhub.lk">Wrong link</a>',
  }));
  await assert.rejects(publisher.publish(ctx), error =>
    error instanceof PublishError && error.ambiguous && !error.retryable && /public TenderHub link/.test(error.message));
});
