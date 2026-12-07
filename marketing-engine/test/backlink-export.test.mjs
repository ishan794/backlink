import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test('published links export is a valid xlsx zip with hyperlinks and escaped text', () => {
  const { toXlsx } = require('../dist/services/backlinks/export.js');
  const file = toXlsx('Published links', ['No', 'Site name', 'Link'], [[1, 'A & <B>', 'https://board.lk/business/tenderhub'], [2, 'C', null]], [5, 20, 40]);
  assert.equal(file.readUInt32LE(0), 0x04034b50);
  assert.equal(file.readUInt32LE(file.length - 22), 0x06054b50);
  assert.equal(file.readUInt16LE(file.length - 12), 6);
  const zlib = require('node:zlib');
  // read entries back and inflate the sheet
  let off = 0; const out = {};
  while (file.readUInt32LE(off) === 0x04034b50) {
    const size = file.readUInt32LE(off + 18), nameLen = file.readUInt16LE(off + 26);
    const name = file.subarray(off + 30, off + 30 + nameLen).toString();
    out[name] = zlib.inflateRawSync(file.subarray(off + 30 + nameLen, off + 30 + nameLen + size)).toString();
    off += 30 + nameLen + size;
  }
  const sheet = out['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /HYPERLINK\(&quot;https:\/\/board\.lk\/business\/tenderhub&quot;/);
  assert.match(sheet, /A &amp; &lt;B&gt;/);
  assert.match(out['[Content_Types].xml'], /spreadsheetml\.sheet\.main\+xml/);
});

test('free plans only: paid-only costs are excluded, free plans with paid upgrades are kept', () => {
  const { isPaidOnly } = require('../dist/services/backlinks/common.js');
  for (const v of ['Paid', 'Paid submissions only', 'Paid membership', 'Paid (fees not published)', "Likely Paid ('List Your Business' leads to a checkout page)", 'New listing one-time USD 99'])
    assert.equal(isPaidOnly(v), true, v);
  for (const v of ['Free', 'Free basic; Premium LKR 4,500/mo', 'Free plan (LKR 0); Annual LKR 5,000', 'Free option (verify)', '', null, 'Confirm current plan', 'No fee mentioned'])
    assert.equal(isPaidOnly(v), false, String(v));
});
