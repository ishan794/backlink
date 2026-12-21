import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Each case loads the engine database module in its own process against a
// private file, the way the server does at startup.
function run(dbPath, script) {
  return spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict'), fs=require('fs');
    const {CONFIG}=require('./dist/config/env.js');
    CONFIG.DB_PATH=${JSON.stringify(dbPath)};
    const db=require('./dist/db/database.js');
    (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1)});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
}

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tenderhub-db-test-'));

test('a corrupt database file stops startup and is left untouched', () => {
  const dir = tempDir();
  const file = path.join(dir, 'marketing_engine.db');
  const garbage = Buffer.from('SQLite format 3\0'.padEnd(4096, '#'));
  fs.writeFileSync(file, garbage);
  const result = run(file, `await db.getDb();`);
  assert.equal(result.status, 1, 'startup must fail closed');
  assert.match(result.stderr, /FATAL: .* not a readable SQLite database/);
  assert.deepEqual(fs.readFileSync(file), garbage, 'the corrupt file must not be replaced by an empty database');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an empty (torn) database file is refused rather than re-initialised', () => {
  const dir = tempDir();
  const file = path.join(dir, 'marketing_engine.db');
  fs.writeFileSync(file, '');
  const result = run(file, `await db.getDb();`);
  assert.equal(result.status, 1);
  assert.equal(fs.statSync(file).size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('writes replace the file atomically and survive a reload', () => {
  const dir = tempDir();
  const file = path.join(dir, 'marketing_engine.db');
  const first = run(file, `
    const [a,b]=await Promise.all([db.getDb(),db.getDb()]);
    assert.equal(a,b,'concurrent first callers must share one in-memory image');
    // A failed write must keep the previous complete file and leave no temp file behind.
    const before=fs.readFileSync(CONFIG.DB_PATH);
    const rename=fs.renameSync; fs.renameSync=()=>{throw new Error('disk full')};
    await assert.rejects(db.execute("INSERT INTO settings (key,value) VALUES ('probe','lost')"), /persistence failed/);
    fs.renameSync=rename;
    assert.deepEqual(fs.readFileSync(CONFIG.DB_PATH),before);
    await db.execute("INSERT OR REPLACE INTO settings (key,value) VALUES ('probe','kept')");
  `);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(fs.readdirSync(dir), ['marketing_engine.db'], 'no temp files may remain');
  const second = run(file, `
    const row=await db.queryOne("SELECT value FROM settings WHERE key='probe'");
    assert.equal(row.value,'kept');
  `);
  assert.equal(second.status, 0, second.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
});
