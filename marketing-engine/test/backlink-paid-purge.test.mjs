import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('paid sites are excluded (kept as history), remembered, and skipped on later imports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlink-paid-'));
  try {
    const script = `const assert=require('node:assert/strict');
      const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir, 'engine.db'))};
      const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
      const {isPaidOnly}=require('./dist/services/backlinks/common.js');
      (async()=>{await db.getDb();
        assert.equal(isPaidOnly('Free basic (no link); website link = paid tier'),true);
        assert.equal(isPaidOnly('New listing one-time USD 99; existing claims free'),true);
        assert.equal(isPaidOnly('Free plan + paid upgrades'),false);
        const paid=await R.create({name:'Paid',url:'https://paid.example'},'test');
        await db.execute("UPDATE backlink_sites SET cost='Paid submissions only' WHERE id=?",[paid.id]);
        await R.create({name:'Free',url:'https://free.example',cost:'Free'},'test');
        const result=await R.purgePaidSites('test');assert.equal(result.removed,1);
        // Excluded, not deleted: the row and its history stay, switched off and marked.
        assert.equal((await R.list()).length,2);
        const kept=await R.get(paid.id);assert.ok(kept.excluded_at);assert.equal(kept.enabled,0);assert.match(kept.excluded_reason,/paid listing/);
        assert.equal((await R.purgePaidSites('test')).removed,0,'an excluded site is not processed twice');
        await assert.rejects(()=>R.create({name:'Paid',url:'https://paid.example'},'test'),/excluded: paid listing/);
        const csv='Website,Submission URL,Free or Paid\\nPaid,https://another-paid.example,Paid\\nFree,https://another-free.example,Free';
        const imported=await R.importCsv(csv,'test');assert.equal(imported.created,1);
        assert.equal(imported.skipped.length,1);
        const blocked=await R.create({name:'Blocked',url:'https://blocked.example'},'test');
        await db.execute("INSERT INTO backlink_discovery_candidates (site_id,stage,verdict,verdict_reason) VALUES (?,'checked','blocked','CAPTCHA')",[blocked.id]);
        assert.equal((await R.purgeBlockedSites('test')).removed,1);
        await assert.rejects(()=>R.create({name:'Blocked',url:'https://blocked.example'},'test'),/excluded: CAPTCHA/);
        process.exit(0);
      })().catch(e=>{console.error(e.stack);process.exit(1)});`;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
