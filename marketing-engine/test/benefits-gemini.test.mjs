import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../dist/config/env.js';
import { BenefitsCampaigns } from '../dist/services/benefits-campaigns.js';

test('Gemini generates real copy and reports rejected keys, invalid output and missing configuration', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = CONFIG.GEMINI_API_KEY;
  try {
    CONFIG.GEMINI_API_KEY = '';
    await assert.rejects(BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT', true), /not configured/);
    assert.equal(await BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT', false), 'Why choose TenderHub?');
    CONFIG.GEMINI_API_KEY = 'test-only-key';
    globalThis.fetch = async (_url, request) => {
      const payload = JSON.parse(request.body);
      assert.equal(payload.generationConfig.responseMimeType, 'application/json');
      assert.match(payload.contents[0].parts[0].text, /Search published tenders/);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ headline: 'Ready to explore tenders?' }) }] } }] });
    };
    assert.equal(await BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT'), 'Ready to explore tenders?');
    globalThis.fetch = async () => new Response('{}', { status: 403 });
    await assert.rejects(BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT'), /HTTP 403/);
    globalThis.fetch = async () => Response.json({ candidates: [{ content: { parts: [{ text: '{"headline":"' + 'long '.repeat(30) + '"}' }] } }] });
    await assert.rejects(BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT'), /does not fit/);
    globalThis.fetch = async () => { throw new Error('sensitive provider details'); };
    await assert.rejects(BenefitsCampaigns.suggestHook('Search published tenders.', 'FEATURE_BENEFIT'), error => !error.message.includes('sensitive') && /could not generate/.test(error.message));
  } finally {
    globalThis.fetch = originalFetch;
    CONFIG.GEMINI_API_KEY = originalKey;
  }
});
