import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlink-schedule-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
process.env.BACKLINK_SCHEDULER = '1';
process.env.BACKLINK_MODE = 'test';
const { tick, status, backup, generateDaily } = await import('../dist/services/backlinks/scheduler.js');
const { stopFile, exclusion } = await import('../dist/services/backlinks/approval-engine.js');
const { BacklinkRegistry } = await import('../dist/services/backlinks/registry.js');
const { discover } = await import('../dist/services/backlinks/discovery.js');
const { execute, queryOne } = await import('../dist/db/database.js');

test('job failure backs off independently and the stop survives ticks', async () => {
  let attempts = 0, successes = 0;
  const tasks = [['bad', 600000, async () => { attempts++; throw Error(); }],
                 ['good', 600000, async () => ++successes]];
  await Promise.all([tick(tasks, 100), tick(tasks, 100)]);
  await tick(tasks, 60099);
  assert.deepEqual([attempts, successes], [1, 1]);
  await tick(tasks, 60100);
  assert.equal((await status()).jobs.find(j => j.name === 'bad').due, 180100);
  fs.writeFileSync(stopFile(), '');
  await tick(tasks, 900000);
  assert.deepEqual([attempts, successes], [2, 1]);
  fs.unlinkSync(stopFile());
});

test('discovery is repeatable and never authorizes a new domain', async () => {
  const feed = 'data/backlink-opportunities.csv';
  assert.ok((await discover(feed, 'test')).created > 0);
  assert.equal((await discover(feed, 'test')).created, 0);
  assert.equal(await queryOne('SELECT id FROM backlink_sites WHERE enabled=1 OR requires_approval=0'), null);
});

test('only permitted, relevant sites enter the test queue, capped per UTC day', async () => {
  const site = await BacklinkRegistry.create({name:'Hashnode', url:'https://demo.hashnode.dev', enabled:true,
    accepts_lk:'Yes', cost:'Free', relevance:'High', priority:'A', account_status:'active',
    backlink_availability:'yes', requires_approval:false}, 'test');
  assert.equal(exclusion(site), 'permission');
  await BacklinkRegistry.setAutomationPolicy(site.id, 'api', 'hashnode', true, 'test');
  await execute("UPDATE backlink_sites SET challenge_status='none' WHERE id=?", [site.id]);
  const eligible = await BacklinkRegistry.get(site.id);
  assert.equal(exclusion(eligible), null);
  assert.equal(exclusion({...eligible, challenge_status:'captcha'}), 'verification');
  assert.equal(exclusion({...eligible, relevance:'low'}), 'quality');
  assert.equal(exclusion({...eligible, requires_approval:1}), 'permission');
  process.env.BACKLINK_DAILY_LIMIT = '0';
  assert.equal((await generateDaily()).queued, 0);
  process.env.BACKLINK_DAILY_LIMIT = '1';
  assert.equal((await generateDaily()).queued, 1);
  assert.equal((await generateDaily()).queued, 0);
  assert.equal((await queryOne('SELECT mode FROM backlink_publications')).mode, 'test');
});

test('backup can be reopened with schedule state intact', async () => {
  await backup();
  const folder = process.env.DATABASE_PATH + '.backups';
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0])));
  assert.equal(db.exec('SELECT failures FROM backlink_schedule WHERE name="bad"')[0].values[0][0], 2);
  db.close();
});

test('browser pass leaves API work untouched and revoked approval blocks delivery', async () => {
  const { BacklinkWorker } = await import('../dist/services/backlinks/worker.js');
  const { schedulerActor } = await import('../dist/services/backlinks/approval-engine.js');
  assert.equal((await BacklinkWorker.runDue(5, schedulerActor, 'browser')).processed, 0);
  await execute('UPDATE backlink_sites SET requires_approval=1');
  assert.equal((await BacklinkWorker.runDue(5, schedulerActor, 'api')).needs_review, 1);
  assert.equal((await queryOne('SELECT status FROM backlink_publications')).status, 'NEEDS_REVIEW');
});
