import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('inline_code config is validated', async () => {
  const { inlineCodeProblem } = await import('../dist/services/backlinks/registry.js');
  assert.equal(inlineCodeProblem(undefined), null);
  assert.equal(inlineCodeProblem({ code_selector: 'input[name=code]', submit_selector: 'button[type=submit]' }), null);
  assert.match(inlineCodeProblem({ submit_selector: 'b' }), /code_selector/);
  assert.match(inlineCodeProblem({ code_selector: 'a' }), /submit_selector/);
  assert.match(inlineCodeProblem({ code_selector: 'a', submit_selector: 'b', url: 'x' }), /unknown key/);
  assert.match(inlineCodeProblem(['a']), /object/);
});

test('square logo is a 512x512 PNG built from the real logo asset', async () => {
  const { squareLogo } = await import('../dist/services/backlinks/publishers.js');
  const sharp = (await import('sharp')).default;
  const file = await squareLogo();
  assert.ok(fs.existsSync(file));
  const meta = await sharp(file).metadata();
  assert.equal(meta.width, 512); assert.equal(meta.height, 512); assert.equal(meta.format, 'png');
});
