import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const KEY = 'k'.repeat(40);

// Each scenario runs in its own process against a private database file, the
// way the engine does at startup. No network is used by these cases.
function run(script, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenderhub-backlinks-'));
  const result = spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict');
    const {CONFIG}=require('./dist/config/env.js');
    CONFIG.DB_PATH=${JSON.stringify(path.join(dir, 'engine.db'))};
    CONFIG.BACKLINK_CREDENTIAL_KEY=${JSON.stringify(env.key ?? KEY)};
    CONFIG.BACKLINK_MODE=${JSON.stringify(env.mode ?? 'test')};
    CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, 'posters'))};
    const db=require('./dist/db/database.js');
    const reg=require('./dist/services/backlinks/registry.js');
    const cred=require('./dist/services/backlinks/credentials.js');
    const common=require('./dist/services/backlinks/common.js');
    const content=require('./dist/services/backlinks/content.js');
    const worker=require('./dist/services/backlinks/worker.js');
    const summary=require('./dist/services/backlinks/summary.js');
    (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e.message);process.exit(1)});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}
const ok = (r) => assert.equal(r.status, 0, r.stderr);

// Pure modules load without a database.
const { classifyResponse } = await import('../dist/services/backlinks/probe.js');
const { findTenderHubLinks } = await import('../dist/services/backlinks/monitor.js');
const { rankTenders, scoreTender, similarity } = await import('../dist/services/backlinks/content.js');
const { parseCsv } = await import('../dist/services/backlinks/registry.js');
const { redact } = await import('../dist/services/backlinks/common.js');

test('probe: a Cloudflare managed challenge is detected and paused for a person', () => {
  const r = classifyResponse({ status: 403, headers: { 'cf-ray': '8a1', server: 'cloudflare', 'cf-mitigated': 'challenge' }, body: '<html><title>Just a moment...</title></html>' });
  assert.equal(r.cloudflare, true);
  assert.equal(r.challenge, 'cloudflare_challenge');
  assert.equal(r.outcome, 'needs_human');
});

test('probe: a Cloudflare-served page without a challenge is reachable', () => {
  const r = classifyResponse({ status: 200, headers: { 'cf-ray': '8a1', server: 'cloudflare' }, body: '<form><input type="email"><input type="password"></form>' });
  assert.equal(r.cloudflare, true);
  assert.equal(r.challenge, 'none');
  assert.equal(r.outcome, 'ok');
  assert.equal(r.loginForm, true);
});

test('probe: reCAPTCHA, hCaptcha, Turnstile and a Cloudflare block are each recognised', () => {
  assert.equal(classifyResponse({ status: 200, headers: {}, body: '<script src="https://www.google.com/recaptcha/api.js"></script>' }).challenge, 'recaptcha');
  assert.equal(classifyResponse({ status: 200, headers: {}, body: '<script src="https://hcaptcha.com/1/api.js"></script>' }).challenge, 'hcaptcha');
  assert.equal(classifyResponse({ status: 200, headers: {}, body: '<div class="cf-turnstile"></div>' }).challenge, 'turnstile');
  const blocked = classifyResponse({ status: 403, headers: { server: 'cloudflare' }, body: 'Sorry, you have been blocked' });
  assert.equal(blocked.challenge, 'cloudflare_block');
  assert.equal(blocked.outcome, 'blocked');
});

test('monitor: follows rel attributes and redirect links exactly as served', () => {
  const html = `
    <a href="https://www.mova.style/">other</a>
    <a href="/go/tenderhub/website" rel="nofollow noopener">site</a>
    <a href="/redir/1?u=tenderhub.lk" rel="noopener nofollow">redir</a>
    <a href='https://tenderhub.lk/?utm_source=x' rel="noopener">TenderHub.lk</a>
    <a href="https://tenderhub.lk/tenders/a" rel="ugc nofollow">ugc</a>`;
  const links = findTenderHubLinks(html, 'https://example.lk/listing/1');
  assert.equal(links.length, 2, 'unresolved redirects are not backlinks');
  assert.equal(links[0].classification, 'dofollow');
  assert.equal(links[0].anchor, 'TenderHub.lk');
  assert.deepEqual(links.map((l) => l.classification).sort(), ['dofollow', 'ugc']);
  assert.equal(findTenderHubLinks('<a href="https://nottenderhub.lk.evil.com">x</a>', 'https://a.lk').length, 0);
});

test('ranking: expired and undated tenders are never promoted', () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const rows = [
    { id: 1, title: 'Expired supply of computers', closing_at: '2026-12-01 10:00:00' },
    { id: 2, title: 'No deadline tender', closing_at: null },
    { id: 3, title: 'Construction of a rural bridge in Kandy', category: 'Civil Construction', closing_at: '2026-12-20 10:00:00', estimated_value: 25_000_000, has_image: 1, buyer: 'RDA' },
    { id: 4, title: 'Supply of office paper', closing_at: '2026-12-05 10:00:00' },
  ];
  assert.equal(scoreTender(rows[0], now), -1);
  const ranked = rankTenders(rows, 10, now);
  assert.deepEqual(ranked.map((r) => r.id), [3, 4]);
});

test('similarity: rephrased copy differs, copied copy is caught', () => {
  const a = 'TenderHub.lk brings public and private tender notices from across Sri Lanka into one searchable place for suppliers.';
  assert.ok(similarity(a, a) > 0.99);
  assert.ok(similarity(a, 'Looking for procurement opportunities in Sri Lanka? TenderHub collects government tenders by sector and district.') < 0.2);
});

test('csv: quoted fields, embedded commas and CRLF parse correctly', () => {
  const rows = parseCsv('A,B,C\r\n1,"x, y","say ""hi"""\r\n2,,\n');
  assert.deepEqual(rows, [['A', 'B', 'C'], ['1', 'x, y', 'say "hi"'], ['2', '', '']]);
});

test('redact: secrets never survive into stored text', () => {
  const out = redact('login failed for ishan@x.lk password=Hunter22 token: abc123', ['Hunter22', 'ishan@x.lk']);
  assert.ok(!out.includes('Hunter22') && !out.includes('abc123') && !out.includes('ishan@x.lk'));
});

test('vault: credentials are sealed at rest and never readable without the key', () => {
  ok(run(`
    const site=await reg.BacklinkRegistry.create({name:'Contacts.lk',url:'https://contacts.lk/register'},'t');
    await cred.BacklinkCredentials.setShared({username:'team@tenderhub.lk',password:'S3cret-Pass!'},'t');
    const res=await cred.BacklinkCredentials.setForSite(site.id,{useShared:true},'t');
    assert.equal(res.username,'te…@tenderhub.lk');
    const rows=await db.queryAll('SELECT secret_cipher FROM backlink_credentials');
    for(const r of rows){ assert.ok(r.secret_cipher.startsWith('v1:')); assert.ok(!r.secret_cipher.includes('S3cret')); }
    const resolved=await cred.BacklinkCredentials.resolve(site.id);
    assert.equal(resolved.password,'S3cret-Pass!');
    const listed=JSON.stringify(await reg.BacklinkRegistry.list());
    assert.ok(!listed.includes('S3cret') && !listed.includes('v1:'),'site list must not expose secrets');
    const logs=JSON.stringify(await db.queryAll('SELECT * FROM audit_logs'));
    assert.ok(!logs.includes('S3cret'),'activity log must not contain the password');
  `));
  const noKey = run(`await reg.BacklinkRegistry.create({name:'A',url:'https://a.lk'},'t'); await cred.BacklinkCredentials.setShared({username:'a@b.lk',password:'x'},'t');`, { key: 'short' });
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /BACKLINK_CREDENTIAL_KEY/);
});

test('registry: additional catalog adds missing domains without overwriting a configured site', () => {
  ok(run(`
    const csv = require('node:fs').readFileSync('data/backlink-additional.csv', 'utf8');
    const original = await reg.BacklinkRegistry.create({
      name: 'Configured Bizdata', url: 'https://bizdata.lk/',
      login_url: 'https://bizdata.lk/login', notes: 'Operator verified rules'
    }, 't');
    const report = await reg.BacklinkRegistry.importCsv(csv, 't', true);
    // Paid-only rows (free plans only) are skipped, as is the row without a URL.
    assert.equal(report.created, 7);
    assert.equal(report.updated, 0);
    assert.equal(report.skipped.filter((x) => x.reason === 'paid listing excluded').length, 4);
    assert.equal(report.skipped.length, 5);
    const after = await reg.BacklinkRegistry.get(original.id);
    assert.equal(after.login_url, 'https://bizdata.lk/login');
    assert.equal(after.notes, 'Operator verified rules');
    assert.equal((await reg.BacklinkRegistry.importCsv(csv, 't', true)).created, 0);
  `));
});

test('registry: CSV import is idempotent and skips dead or URL-less rows', () => {
  ok(run(`
    const csv='Priority,Group,Website,Submission / contact link,Free or Paid,Backlink allowed?,DoFollow / NoFollow,How checked\\n'
      +'A,LK directory,Contacts.lk,https://contacts.lk/register,Free,Yes,DoFollow,Verified on live profile\\n'
      +'A,LK directory,OnTop.lk,https://ontop.lk/add-listing,Free,Yes,DoFollow,Verified\\n'
      +'X,LK,fastad.lk,,,,,DEAD - skip\\n'
      +'D,LK classifieds,Saleme.lk,https://www.saleme.lk,Free,No,No link,Verified\\n';
    const first=await reg.BacklinkRegistry.importCsv(csv,'t');
    assert.equal(first.created,3); assert.equal(first.skipped.length,1);
    const again=await reg.BacklinkRegistry.importCsv(csv,'t');
    assert.equal(again.created,0); assert.equal(again.updated,3);
    const sites=await reg.BacklinkRegistry.list();
    assert.equal(sites.length,3);
    const contacts=sites.find(s=>s.domain==='contacts.lk');
    assert.equal(contacts.link_rel,'dofollow'); assert.equal(contacts.link_rel_verified,true);
    assert.equal(contacts.automation_policy,'manual','automation is never enabled by import');
    assert.equal(sites.find(s=>s.domain==='saleme.lk').backlink_availability,'no');
  `));
});

test('policy: automation needs an explicit terms confirmation and a real publisher', () => {
  ok(run(`
    const s=await reg.BacklinkRegistry.create({name:'dev.to',url:'https://dev.to'},'t');
    await assert.rejects(reg.BacklinkRegistry.setAutomationPolicy(s.id,'api','devto',false,'t'),/terms/);
    await assert.rejects(reg.BacklinkRegistry.setAutomationPolicy(s.id,'api','spam-network',true,'t'),/supported publisher/);
    await assert.rejects(reg.BacklinkRegistry.setAutomationPolicy(s.id,'browser_permitted',undefined,true,'t'),/publish_config/);
    const done=await reg.BacklinkRegistry.setAutomationPolicy(s.id,'api','devto',true,'staff#7');
    assert.equal(done.publishing_capability,'api:devto'); assert.equal(done.automation_confirmed_by,'staff#7');
  `));
});

test('content + worker: approval gate, cross-site dedupe, idempotent queue, manual flow', () => {
  ok(run(`
    const now=new Date(Date.now()+20*86400000).toISOString().slice(0,19).replace('T',' ');
    await db.execute("INSERT INTO tenders (source_id,reference,slug,title,buyer,category,district,closing_at,tender_url) VALUES ('s1','R1','bridge','Construction of a bridge','RDA','Civil Construction','Kandy',?,'https://tenderhub.lk/tenders/bridge')",[now]);
    const a=await reg.BacklinkRegistry.create({name:'Site A',url:'https://a.lk'},'t');
    const b=await reg.BacklinkRegistry.create({name:'Site B',url:'https://b.lk'},'t');
    const ca=await content.BacklinkContent.generate(a.id,{kind:'company_profile'},'t');
    const cb=await content.BacklinkContent.generate(b.id,{kind:'company_profile'},'t');
    assert.equal(ca.status,'PENDING_APPROVAL');
    assert.notEqual(ca.description,cb.description,'two sites must get different text');
    assert.ok(content.similarity(ca.description,cb.description)<0.55);
    assert.ok(ca.poster_path && require('fs').existsSync(ca.poster_path), 'company profile gets the ad poster');
    assert.notEqual(ca.poster_path, cb.poster_path);
    assert.match(ca.target_url,/^https:\\/\\/tenderhub\\.lk\\/\\?utm_source=a\\.lk/);
    await assert.rejects(worker.BacklinkWorker.queue(ca.id,'test','t'),/Approve/);
    await content.BacklinkContent.approve(ca.id,'staff#1');
    await assert.rejects(worker.BacklinkWorker.queue(ca.id,'live','t'),/BACKLINK_MODE=test/);
    const p1=await worker.BacklinkWorker.queue(ca.id,'test','t');
    const p2=await worker.BacklinkWorker.queue(ca.id,'test','t');
    assert.equal(p1.id,p2.id,'repeat queue returns the same publication');
    assert.equal(p1.status,'DRY_RUN','manual site in test mode is a dry run, never counted as published');
    const s=await summary.backlinkSummary();
    assert.equal(s.publications.published,0); assert.equal(s.publications.dry_runs,1);
    assert.equal(s.content.generated,2);
  `));
});

// ---------------------------------------------------------------------------
// Real Chromium + real HTTP against a local fixture server (no third parties).
// ---------------------------------------------------------------------------
function fixtureServer() {
  let linked = true;
  const server = http.createServer((req, res) => {
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(body); };
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/ip') return send(200, JSON.stringify({ ip: '127.0.0.1' }), { 'content-type': 'application/json' });
    if (url.pathname === '/login') return send(200, '<form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"><button type="submit">Log in</button></form>');
    if (url.pathname === '/captcha-login') return send(200, '<form><input type="email"><input type="password"><div class="g-recaptcha"></div><script src="https://www.google.com/recaptcha/api.js"></script></form>');
    if (url.pathname === '/session' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const p = new URLSearchParams(body);
        if (p.get('email') === 'team@tenderhub.lk' && p.get('password') === 'Right-Pass-1') return send(302, '', { location: '/dashboard', 'set-cookie': 'sid=ok; Path=/; HttpOnly' });
        return send(200, '<p class="err">Invalid password</p><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"><button type="submit">Log in</button></form>');
      });
      return;
    }
    if (url.pathname === '/dashboard') return /sid=ok/.test(req.headers.cookie || '') ? send(200, '<div id="account">Signed in</div>') : send(302, '', { location: '/login' });
    if (url.pathname === '/listing') return send(200, linked ? '<a href="https://tenderhub.lk/" rel="noopener">TenderHub.lk</a>' : '<p>removed</p>');
    send(404, 'not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}`, unlink: () => { linked = false; } })));
}

function runAsync(script, extraConfig = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenderhub-backlinks-'));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', `
      const assert=require('node:assert/strict');
      const {CONFIG}=require('./dist/config/env.js');
      CONFIG.DB_PATH=${JSON.stringify(path.join(dir, 'engine.db'))};
      CONFIG.BACKLINK_CREDENTIAL_KEY=${JSON.stringify(KEY)};
      CONFIG.BACKLINK_ARTIFACTS_DIR=${JSON.stringify(path.join(dir, 'artifacts'))};
      ${extraConfig}
      const db=require('./dist/db/database.js');
      const reg=require('./dist/services/backlinks/registry.js');
      const cred=require('./dist/services/backlinks/credentials.js');
      const browser=require('./dist/services/backlinks/browser.js');
      const monitor=require('./dist/services/backlinks/monitor.js');
      (async()=>{${script}})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e.message);process.exit(1)});
    `], { cwd: process.cwd() });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, stderr }); });
  });
}

const browserAvailable = await (async () => {
  try { const { launchBrowser } = await import('../dist/services/backlinks/browser.js'); const b = await launchBrowser(true); await b.close(); return true; }
  catch { return false; }
})();

test('chromium login: success saves a sealed session, wrong password fails, CAPTCHA pauses for a person', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const fx = await fixtureServer();
  try {
    const r = await runAsync(`
      const site=await reg.BacklinkRegistry.create({name:'Fixture',url:'${fx.base}/',login_url:'${fx.base}/login',login_config:{success_selector:'#account',check_url:'${fx.base}/dashboard'}},'t');
      await cred.BacklinkCredentials.setForSite(site.id,{secret:{username:'team@tenderhub.lk',password:'Wrong-Pass'}},'t');
      const bad=await browser.BacklinkBrowser.testLogin(site.id,'t');
      assert.equal(bad.outcome,'failed',bad.detail);
      assert.ok(!JSON.stringify(bad).includes('Wrong-Pass'));
      await cred.BacklinkCredentials.setForSite(site.id,{secret:{username:'team@tenderhub.lk',password:'Right-Pass-1'}},'t');
      const good=await browser.BacklinkBrowser.testLogin(site.id,'t');
      assert.equal(good.outcome,'success',good.detail);
      const sess=await db.queryOne('SELECT state_cipher,status FROM backlink_sessions WHERE site_id=?',[site.id]);
      assert.equal(sess.status,'active'); assert.ok(sess.state_cipher.startsWith('v1:')); assert.ok(!sess.state_cipher.includes('sid=ok'));
      const again=await browser.BacklinkBrowser.checkSession(site.id);
      assert.equal(again.valid,true,again.reason);
      const cap=await reg.BacklinkRegistry.create({name:'Captcha',url:'http://localhost:${new URL(fx.base).port}/',login_url:'http://localhost:${new URL(fx.base).port}/captcha-login'},'t');
      await cred.BacklinkCredentials.setForSite(cap.id,{secret:{username:'a@b.lk',password:'x'}},'t');
      const paused=await browser.BacklinkBrowser.testLogin(cap.id,'t');
      assert.equal(paused.outcome,'needs_human'); assert.equal(paused.challenge,'recaptcha');
      const row=await reg.BacklinkRegistry.get(cap.id);
      assert.equal(row.login_status,'needs_human');
    `, `CONFIG.BACKLINK_EGRESS_CHECK_URL='${fx.base}/ip';`);
    assert.equal(r.status, 0, r.stderr);
  } finally { fx.server.close(); }
});

test('monitor: a live followed link becomes LOST only after it was seen live', async () => {
  const fx = await fixtureServer();
  try {
    const port = new URL(fx.base).port;
    const first = await runAsync(`
      const site=await reg.BacklinkRegistry.create({name:'Fixture',url:'${fx.base}/'},'t');
      const l=await monitor.BacklinkMonitor.track(site.id,'${fx.base}/listing',null,'t');
      assert.equal(l.status,'LIVE'); assert.equal(l.classification,'dofollow');
      const s=await reg.BacklinkRegistry.get(site.id);
      assert.equal(s.link_rel,'dofollow'); assert.equal(s.link_rel_verified,1);
      const never=await monitor.BacklinkMonitor.track(site.id,'${fx.base}/login',null,'t');
      assert.equal(never.status,'NOT_FOUND');
    `);
    assert.equal(first.status, 0, first.stderr);
    fx.unlink();
    const second = await runAsync(`
      const site=await reg.BacklinkRegistry.create({name:'Fixture',url:'${fx.base}/'},'t');
      await db.execute("INSERT INTO backlink_links (site_id,page_url,status,first_seen_at) VALUES (?,?,'LIVE','2026-01-01 00:00:00')",[site.id,'${fx.base}/listing']);
      assert.equal((await monitor.BacklinkMonitor.check(1)).status,'PENDING');
      const l=await monitor.BacklinkMonitor.check(1);
      assert.equal(l.status,'LOST'); assert.ok(l.lost_at);
    `);
    assert.equal(second.status, 0, second.stderr);
  } finally { fx.server.close(); }
});

test('content: 40 sites each get company-profile text distinct from every other site', () => {
  ok(run(`
    const texts=[];
    for(let i=1;i<=40;i++){
      const s=await reg.BacklinkRegistry.create({name:'Site '+i,url:'https://site'+i+'.lk'},'t');
      const c=await content.BacklinkContent.generate(s.id,{kind:'company_profile'},'t');
      assert.match(c.description,/TenderHub/);
      texts.push(c.description);
    }
    let worst=0;
    for(let a=0;a<texts.length;a++) for(let b=a+1;b<texts.length;b++) worst=Math.max(worst,content.similarity(texts[a],texts[b]));
    assert.ok(worst<0.55,'worst pairwise overlap '+worst);
    const again=await content.BacklinkContent.generate(1,{kind:'company_profile'},'t');
    assert.ok(content.similarity(again.description,texts[0])<0.55,'a second item for the same site is also new text');
  `));
});

test('worker: an interrupted publish is never retried automatically', () => {
  ok(run(`
    const a=await reg.BacklinkRegistry.create({name:'Site A',url:'https://a.lk'},'t');
    const c=await content.BacklinkContent.generate(a.id,{kind:'company_profile'},'t');
    await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key,claimed_at,attempt_count) VALUES (?,?,'live','PUBLISHING','k1','2020-01-01 00:00:00',1)",[a.id,c.id]);
    const r=await worker.BacklinkWorker.runDue(5,'t');
    assert.equal(r.reclaimed,1);
    const p=await db.queryOne("SELECT status,last_error FROM backlink_publications WHERE idempotency_key='k1'");
    assert.equal(p.status,'NEEDS_REVIEW'); assert.match(p.last_error,/Check the site/);
    await assert.rejects(worker.BacklinkWorker.retry(1,'t'),/Ambiguous/);
  `));
});

test('worker: a queued job moves to manual review when automation permission is removed', () => {
  ok(run(`
    const network=require('./dist/services/backlinks/network.js');
    network.BacklinkNetwork.assertHealthy=async()=> '127.0.0.1';
    const site=await reg.BacklinkRegistry.create({name:'Manual site',url:'https://manual.example'},'t');
    const item=await content.BacklinkContent.generate(site.id,{kind:'company_profile'},'t');
    await content.BacklinkContent.approve(item.id,'staff#1');
    const created=await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (?,?,'live','QUEUED','manual-transition')",[site.id,item.id]);
    const result=await worker.BacklinkWorker.runDue(1,'t');
    const publication=await db.queryOne('SELECT status,last_error FROM backlink_publications WHERE id=?',[created.lastInsertRowid]);
    assert.equal(result.processed,1);
    assert.equal(publication.status,'AWAITING_MANUAL');
    assert.match(publication.last_error,/Automation is not enabled/);
  `, { mode: 'live' }));
});

// Registration fixture: a site with real sign-up and login forms and its own user table.
function signupServer() {
  const users = new Map();
  const form = (action, extra = '') => `<form method="post" action="${action}"><input name="full_name" id="name"><input type="email" name="email" id="email">
    <input type="password" name="password" id="pw"><input type="password" name="password2" id="pw2"><input type="checkbox" name="agree" id="agree" value="1">${extra}<button type="submit">Create account</button></form>`;
  const server = http.createServer((req, res) => {
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(body); };
    const url = new URL(req.url, 'http://x');
    const post = (fn) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => fn(new URLSearchParams(b))); };
    if (url.pathname === '/ip') return send(200, JSON.stringify({ ip: '127.0.0.1' }), { 'content-type': 'application/json' });
    if (url.pathname === '/login') return send(200, '<form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"><button type="submit">Log in</button></form>');
    if (url.pathname === '/session' && req.method === 'POST') return post((p) => users.get(p.get('email'))?.password === p.get('password')
      ? send(302, '', { location: '/dashboard', 'set-cookie': 'sid=ok; Path=/' })
      : send(200, '<p class="err">Invalid</p><form method="post" action="/session"><input type="email" name="email"><input type="password" name="password"><button type="submit">Log in</button></form>'));
    if (url.pathname === '/dashboard') return /sid=ok/.test(req.headers.cookie || '') ? send(200, '<div id="account">Signed in</div>') : send(302, '', { location: '/login' });
    if (url.pathname === '/signup') return req.method === 'POST' ? undefined : send(200, form('/signup'));
    if (url.pathname === '/signup-captcha') return send(200, form('/signup', '<div class="h-captcha" data-sitekey="x"></div>'));
    send(404, 'not found');
  });
  server.prependListener('request', (req, res) => {
    if (req.method !== 'POST' || new URL(req.url, 'http://x').pathname !== '/signup') return;
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const p = new URLSearchParams(b);
      if (users.has(p.get('email'))) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p class="error">Email already registered</p>'); }
      if (p.get('agree') !== '1' || p.get('password') !== p.get('password2') || !p.get('full_name')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p class="error">Form incomplete</p>'); }
      users.set(p.get('email'), { password: p.get('password'), name: p.get('full_name') });
      res.writeHead(302, { location: '/dashboard', 'set-cookie': 'sid=ok; Path=/' }); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, users, base: `http://127.0.0.1:${server.address().port}` })));
}

const REG_SETUP = (base) => `
  const register=require('./dist/services/backlinks/register.js');
  const site=await reg.BacklinkRegistry.create({name:'Signup fixture',url:'${base}/',login_url:'${base}/login',registration_url:'${base}/signup',
    login_config:{success_selector:'#account',check_url:'${base}/dashboard'},
    register_config:{fields:{'#name':'{{full_name}}','#email':'{{email}}','#pw':'{{password}}','#pw2':'{{password}}'},check:['#agree'],success_selector:'#account',failure_selector:'.error'}},'t');
  await cred.BacklinkCredentials.setForSite(site.id,{secret:{username:'team@tenderhub.lk',password:'New-Pass-9',extra:{full_name:'TenderHub Team'}}},'t');
`;

test('registration: never without an admin terms confirmation; test mode fills but never submits', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const fx = await signupServer();
  try {
    const r = await runAsync(REG_SETUP(fx.base) + `
      const gated=await register.BacklinkAccounts.ensure(site.id,'t');
      assert.equal(gated.status,'no_account',JSON.stringify(gated));
      assert.equal(gated.steps[0].outcome,'failed');
      await assert.rejects(()=>reg.BacklinkRegistry.setAutoRegister(site.id,true,false,'t'),/terms/);
      await reg.BacklinkRegistry.setAutoRegister(site.id,true,true,'admin@tenderhub');
      const dry=await register.BacklinkAccounts.ensure(site.id,'t');
      assert.equal(dry.status,'dry_run',JSON.stringify(dry));
      assert.equal((await reg.BacklinkRegistry.get(site.id)).account_status,'none');
      assert.ok(!JSON.stringify(dry).includes('New-Pass-9'));
    `, `CONFIG.BACKLINK_EGRESS_CHECK_URL='${fx.base}/ip'; CONFIG.BACKLINK_MODE='test';`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fx.users.size, 0, 'test mode must not create an account');
  } finally { fx.server.close(); }
});

test('registration: live mode creates the account once, signs in, and pauses at a CAPTCHA', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const fx = await signupServer();
  try {
    const r = await runAsync(REG_SETUP(fx.base) + `
      await reg.BacklinkRegistry.setAutoRegister(site.id,true,true,'admin@tenderhub');
      const done=await register.BacklinkAccounts.ensure(site.id,'t');
      assert.equal(done.status,'signed_in',JSON.stringify(done));
      assert.deepEqual(done.steps.map(s=>s.step+':'+s.outcome),['login:failed','register:registered','login_after_register:success']);
      const row=await reg.BacklinkRegistry.get(site.id);
      assert.equal(row.account_status,'active'); assert.equal(row.login_status,'success');
      await assert.rejects(()=>register.BacklinkRegistration.register(site.id,'t'),/never registered twice/);
      const again=await register.BacklinkAccounts.ensure(site.id,'t');
      assert.equal(again.status,'signed_in'); assert.equal(again.steps[0].step,'session');
      const missing=await reg.BacklinkRegistry.create({name:'No details',url:'http://localhost:${new URL(fx.base).port}/',registration_url:'http://localhost:${new URL(fx.base).port}/signup',
        register_config:{fields:{'#name':'{{full_name}}','#email':'{{email}}'}}},'t');
      await cred.BacklinkCredentials.setForSite(missing.id,{secret:{username:'x@tenderhub.lk',password:'p'}},'t');
      await reg.BacklinkRegistry.setAutoRegister(missing.id,true,true,'admin');
      const m=await register.BacklinkRegistration.register(missing.id,'t');
      assert.equal(m.outcome,'error'); assert.match(m.detail,/full_name/);
      const cap=await reg.BacklinkRegistry.create({name:'Captcha signup',url:'http://[::1]:${new URL(fx.base).port}/',registration_url:'http://127.0.0.1:${new URL(fx.base).port}/signup-captcha'},'t');
      await cred.BacklinkCredentials.setForSite(cap.id,{secret:{username:'y@tenderhub.lk',password:'p'}},'t');
      await reg.BacklinkRegistry.setAutoRegister(cap.id,true,true,'admin');
      const c=await register.BacklinkRegistration.register(cap.id,'t');
      assert.equal(c.outcome,'needs_human',c.detail); assert.equal(c.challenge,'hcaptcha');
      assert.equal((await reg.BacklinkRegistry.get(cap.id)).account_status,'none');
    `, `CONFIG.BACKLINK_EGRESS_CHECK_URL='${fx.base}/ip'; CONFIG.BACKLINK_MODE='live';`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fx.users.size, 1);
    assert.equal(fx.users.get('team@tenderhub.lk').name, 'TenderHub Team');
  } finally { fx.server.close(); }
});

test('mcp: protocol handshake, tool list, argument validation and engine errors', async () => {
  const child = spawn(process.execPath, ['mcp/backlinks-mcp.mjs'], { cwd: process.cwd(), env: { ...process.env, MARKETING_API_KEY: KEY, BACKLINK_ENGINE_URL: 'http://127.0.0.1:9' } });
  const lines = [];
  child.stdout.on('data', (d) => lines.push(...d.toString().trim().split('\n')));
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'backlinks_add_site', arguments: { name: 'x' } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'backlinks_add_site', arguments: { name: 'x', url: 'javascript:alert(1)' } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'backlinks_status', arguments: {} } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'backlinks_set_form_mapping', arguments: { site_id: 1, publish_config: { url: 'https://x.lk/add', fields: { '#a': 'title' } } } } });
  const deadline = Date.now() + 15000;
  while (lines.length < 6 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  child.kill();
  const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(byId[1].result.serverInfo.name, 'tenderhub-backlinks');
  const names = byId[2].result.tools.map((t) => t.name);
  for (const n of ['backlinks_add_site', 'backlinks_auto_sign_in', 'backlinks_generate_content', 'backlinks_list_links', 'backlinks_accounts_overview', 'backlinks_complete_email_verification', 'backlinks_mailbox_status', 'backlinks_schedule_status', 'backlinks_schedule_make_next_ad', 'backlinks_inspect_form', 'backlinks_set_form_mapping', 'backlinks_view_run_screenshot', 'backlinks_view_poster']) assert.ok(names.includes(n), n);
  for (const banned of ['credential', 'approve', 'password', 'delete', 'publish_live', 'auto_register']) assert.ok(!names.some((n) => n.includes(banned)), `no ${banned} tool`);
  assert.match(byId[3].error.message, /url is required/);
  assert.match(byId[4].error.message, /url is not valid/);
  assert.equal(byId[5].result.isError, true);
  assert.match(byId[5].result.content[0].text, /unreachable/);
  assert.equal(byId[6].result.isError, true);
  assert.match(byId[6].result.content[0].text, /submit_selector is required/);
});

test('registry: removing a tracked site archives it and preserves related records', () => {
  ok(run(`
    const monitor=require('./dist/services/backlinks/monitor.js');
    const s=await reg.BacklinkRegistry.create({name:'Gone',url:'https://gone.lk/'},'t');
    const keep=await reg.BacklinkRegistry.create({name:'Kept',url:'https://kept.lk/'},'t');
    await cred.BacklinkCredentials.setForSite(s.id,{secret:{username:'a@b.lk',password:'p'}},'t');
    for (const id of [s.id, keep.id]) {
      const c=await content.BacklinkContent.generate(id,{kind:'company_profile'},'t');
      await content.BacklinkContent.approve(c.id,'t');
      await worker.BacklinkWorker.queue(c.id,'test','t');
      await db.execute("INSERT INTO backlink_links (site_id, page_url, status) VALUES (?, ?, 'LIVE')",[id,'https://'+id+'.example/listing']);
    }
    await reg.BacklinkRegistry.remove(s.id,'t');
    assert.equal((await reg.BacklinkRegistry.get(s.id)).enabled,0);
    for(const t of ['backlink_content','backlink_publications','backlink_links']){
      assert.equal((await db.queryOne("SELECT count(*) n FROM "+t+" WHERE site_id=?",[s.id])).n,1,t);
    }
    const sum=await summary.backlinkSummary();
    assert.equal(sum.content.generated,2); assert.equal(sum.links.tracked,2);
  `));
});

test('mailbox: only verification links on the site\'s own domain are picked, tokens are masked', async () => {
  const { extractVerificationLinks, maskLink } = await import('../dist/services/backlinks/mailbox.js');
  const html = `<p>Welcome!</p>
    <a href="https://evil.example/verify?token=1">Verify your email</a>
    <a href="https://www.site.lk/unsubscribe?u=1">Unsubscribe</a>
    <a href="https://www.site.lk/account/verify?token=abcdefghijklmnopqrstuvwxyz&amp;id=7">Confirm your account</a>
    <a href="https://site.lk/privacy">Privacy</a>
    Or paste https://mail.site.lk/activate/XYZ123456789012345678 in your browser.`;
  const links = extractVerificationLinks(html, ['site.lk']);
  assert.equal(links[0].url, 'https://www.site.lk/account/verify?token=abcdefghijklmnopqrstuvwxyz&id=7');
  assert.ok(links.some((l) => l.url.startsWith('https://mail.site.lk/activate/')));
  assert.ok(!links.some((l) => /evil|unsubscribe|privacy/.test(l.url)));
  assert.deepEqual(extractVerificationLinks('<a href="https://other.lk/verify?t=1">verify</a>', ['site.lk']), []);
  assert.equal(maskLink(links[0].url), 'www.site.lk/account/verify?…');
});

test('mailbox: only a Google App Password is accepted, and it is sealed', () => {
  ok(run(`
    const mb=require('./dist/services/backlinks/mailbox.js');
    await assert.rejects(()=>mb.BacklinkMailbox.set({email:'team@tenderhub.lk',app_password:'Normal-Pass-123'},'t'),/App Password/);
    await assert.rejects(()=>mb.BacklinkMailbox.set({email:'not-an-email',app_password:'abcdabcdabcdabcd'},'t'),/Gmail/);
    await db.execute("INSERT INTO backlink_mailboxes (email, host, port, secret_cipher) VALUES (?, 'imap.gmail.com', 993, ?)",['team@tenderhub.lk',common.sealSecret('abcdabcdabcdabcd')]);
    const row=await db.queryOne('SELECT secret_cipher FROM backlink_mailboxes');
    assert.ok(row.secret_cipher.startsWith('v1:')); assert.ok(!row.secret_cipher.includes('abcdabcd'));
    const listed=JSON.stringify(await mb.BacklinkMailbox.list());
    assert.ok(!listed.includes('abcdabcd') && !listed.includes('secret_cipher'));
    const s=await reg.BacklinkRegistry.create({name:'M',url:'https://m.lk/'},'t');
    await cred.BacklinkCredentials.setForSite(s.id,{secret:{username:'TEAM@tenderhub.lk',password:'p'}},'t');
    assert.equal((await mb.BacklinkMailbox.forSite(s.id)).email,'team@tenderhub.lk');
  `));
});

test('admin panel: served with a strict CSP, API still needs the key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenderhub-admin-'));
  const port = 4400 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, ['dist/index.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), DATABASE_PATH: path.join(dir, 'e.db'), MARKETING_API_KEY: KEY, BACKLINK_CREDENTIAL_KEY: KEY, AI_PROVIDER: 'fallback', NODE_ENV: 'test' } });
  try {
    let page;
    for (let i = 0; i < 60 && !page; i++) { await new Promise((r) => setTimeout(r, 250)); page = await fetch(`http://127.0.0.1:${port}/backlinks-admin`).catch(() => null); }
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/); assert.match(csp, /frame-ancestors 'none'/); assert.ok(!/unsafe-inline/.test(csp));
    const html = await page.text();
    assert.match(html,/backlinks-admin-advanced/);
    const advanced=await (await fetch('http://127.0.0.1:'+port+'/backlinks-admin-advanced.html')).text();
    assert.match(advanced, /Gmail for verification emails/); assert.ok(!/<script>(?!<)/.test(html), 'no inline script');
    assert.equal((await fetch(`http://127.0.0.1:${port}/backlinks-admin.js`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/backlinks/mailboxes`)).status, 403);
    const ok2 = await fetch(`http://127.0.0.1:${port}/api/v1/backlinks/mailboxes`, { headers: { 'x-marketing-key': KEY } });
    assert.equal(ok2.status, 200); assert.deepEqual((await ok2.json()).data, []);
  } finally { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ad poster: tenderhub.lk-style template renders every format', () => {
  ok(run(`
    const sharp=require('sharp');
    const ap=require('./dist/services/backlinks/ad-poster.js');
    for (const [format,{w,h}] of Object.entries(ap.AD_POSTER_FORMATS)) {
      for (let v=0; v<ap.AD_POSTER_VARIANTS.length; v++) {
        const buf=await ap.renderAdPoster({format,variant:v,activeTenders:v===0?1234:0});
        const m=await sharp(buf).metadata();
        assert.equal(m.format,'jpeg'); assert.equal(m.width,w); assert.equal(m.height,h);
        assert.ok(buf.length>40000,'poster has real content');
      }
    }
    const a=await ap.renderAdPoster({variant:0}), b=await ap.renderAdPoster({variant:1});
    assert.notDeepEqual(a,b,'variants differ');
  `));
});

test('ad poster: design pool has unique designs, every headline and colour, all render', () => {
  ok(run(`
    const sharp=require('sharp');
    const ap=require('./dist/services/backlinks/ad-poster.js');
    const all=ap.allDesigns();
    assert.equal(all.length,ap.AD_POSTER_DESIGN_COUNT);
    assert.equal(new Set(all.map(ap.designKey)).size,all.length,'no design appears twice');
    assert.ok(ap.AD_POSTER_DESIGN_COUNT>=500);
    // A day's three posters differ in headline and colour.
    for (let i=0;i+3<=60;i+=3){ const d=all.slice(i,i+3); assert.equal(new Set(d.map(x=>x.h)).size,3); assert.equal(new Set(d.map(x=>x.p)).size,3); }
    assert.deepEqual(ap.parseDesignKey('h3-s4-p5'),{h:3,s:4,p:5});
    assert.equal(ap.parseDesignKey('h99-s0-p0'),null);
    const seen=new Set();
    for (const d of all.slice(0,6)) {
      const buf=await ap.renderAdPoster({design:d});
      const m=await sharp(buf).metadata(); assert.equal(m.width,1080); assert.equal(m.height,1350);
      const h=require('crypto').createHash('sha256').update(buf).digest('hex'); assert.ok(!seen.has(h)); seen.add(h);
    }
    // The original three posters are unchanged by the pool.
    const legacy=await ap.renderAdPoster({variant:1}), same=await ap.renderAdPoster({design:{h:1,s:1,p:0}});
    assert.deepEqual(legacy,same);
  `));
});

test('daily posters: up to 3 ads a day, one website each, saved posters reused, no poster without a website, approval locked on, restart-safe', () => {
  ok(run(`
    const sch=require('./dist/services/backlinks/schedule.js');
    const S=sch.BacklinkSchedule;
    // Fri 4 Dec 2026 11:00 in Colombo = 05:30 UTC; 09:00 = 03:30 UTC; Sat 5 Dec.
    const fri11=new Date('2026-12-04T05:30:00Z'), fri9=new Date('2026-12-04T03:30:00Z'), sat=new Date('2026-12-05T05:30:00Z'), mon=new Date('2026-12-07T05:30:00Z');
    assert.equal(sch.colombo(fri11).dayKey,'2026-12-04');
    assert.equal((await S.tick('t',false,fri11)).note,'Schedule is off.');
    const cfg={url:'https://x/add',no_login:true,fields:{'#t':'title'},submit_selector:'#go'};
    const ids=[];
    for (const n of ['one','two','three','four']) {
      const site=await reg.BacklinkRegistry.create({name:'Dir '+n,url:'https://'+n+'.lk/',publish_config:cfg},'t');
      await cred.BacklinkCredentials.setForSite(site.id,{secret:{username:'a@b.lk',password:'p'}},'t');
      await reg.BacklinkRegistry.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[site.id]);
      ids.push(site.id);
    }
    await reg.BacklinkRegistry.create({name:'Manual only',url:'https://manual.lk/'},'t');
    await assert.rejects(S.update({daily_posters:4},'t'),/1 to 3/);
    await assert.rejects(S.update({auto_approve:true},'staff#admin'),/locked off/);
    await db.execute('UPDATE backlink_schedule SET auto_approve=1 WHERE id=1');
    assert.equal((await S.settings()).auto_approve,false,'a stored auto-approve flag is ignored while locked');
    await S.update({enabled:true,daily_posters:3,per_site_weekly_limit:1},'staff#admin');
    assert.equal((await S.status(fri11)).eligible_sites.length,4,'manual site is never eligible');
    assert.equal((await S.tick('t',false,fri9)).note,"Today's posters are not due yet.");
    assert.equal((await S.tick('t',false,sat)).note,'Today is not a posting day.');

    const r1=await S.tick('t',false,fri11);
    assert.equal(r1.made,3,r1.note); assert.equal(r1.rendered,3); assert.equal(r1.reused,0);
    const report=(await S.reports())[0];
    assert.equal(report.day_key,'2026-12-04'); assert.match(report.status,/^done/); assert.equal(report.report.auto_approve,false);
    assert.equal(report.report.posters_after.total,3,'every new poster is saved in the library');
    let st=await S.status(fri11);
    assert.equal(st.today_posters.length,3);
    assert.equal(new Set(st.today_posters.map(p=>p.site_id)).size,3,'3 different websites');
    assert.equal(new Set(st.today_posters.map(p=>p.design_key)).size,3,'3 different designs');
    assert.ok(st.today_posters.every(p=>p.status==='assigned'&&p.run_status==='pending_approval'),'nothing is published without approval');
    assert.equal(st.today_counts.posters_generated,3); assert.equal(st.today_counts.websites_selected,3);
    assert.equal(st.today_counts.waiting_approval,3); assert.equal(st.today_counts.websites_remaining,1);
    const hashes=(await db.queryAll('SELECT image_hash, poster_path FROM backlink_daily_posters')).map(r=>r.image_hash);
    assert.equal(new Set(hashes).size,3);
    const posts=await content.BacklinkContent.list({});
    assert.equal(posts.length,3,'one content item per poster');
    const rows=await db.queryAll('SELECT poster_path, site_id FROM backlink_daily_posters');
    for (const p of posts) assert.equal(p.poster_path, rows.find(r=>r.site_id===p.site_id).poster_path,'the website gets its own poster');

    // Restart / second pass the same day: nothing new.
    const again=await S.tick('t',false,fri11); assert.equal(again.made,0); assert.match(again.note,/all 3 posters/);
    const forced=await S.tick('t',true,fri11); assert.equal(forced.made,0);
    assert.equal((await db.queryAll('SELECT id FROM backlink_daily_posters')).length,3);

    // Interrupted pass: a slot left 'generating' with content already made is adopted, not remade.
    await db.execute("UPDATE backlink_daily_posters SET status='generating', run_id=NULL, content_id=NULL WHERE slot=3 AND day_key='2026-12-04'");
    await db.execute("DELETE FROM backlink_schedule_runs WHERE id=(SELECT MAX(id) FROM backlink_schedule_runs)");
    await S.tick('t',false,fri11);
    assert.equal((await content.BacklinkContent.list({})).length,3,'no second content after a restart');
    assert.equal((await S.status(fri11)).today_posters.filter(p=>p.status==='assigned').length,3);

    // Next posting day: per-site weekly cap leaves only the fourth site. It gets a saved poster;
    // the other 2 slots have no website, so no poster is made for them.
    const r2=await S.tick('t',false,mon);
    assert.equal(r2.assigned,1,r2.note); assert.equal(r2.reused,1); assert.equal(r2.rendered,0);
    st=await S.status(mon);
    assert.deepEqual(st.today_posters.map(p=>p.status),['assigned','no_site','no_site']);
    assert.equal(st.today_posters[0].site_id,ids[3],'the never-used website is picked first');
    assert.equal(st.today_counts.posters_generated,1); assert.equal(st.today_counts.websites_selected,1); assert.equal(st.today_counts.no_website,2);
    assert.ok(st.today_posters.slice(1).every(p=>!p.has_poster),'no poster without a website');
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM backlink_posters')).n,3,'no new poster was generated');
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM backlink_poster_uses WHERE site_id=?',[ids[3]])).n,1);
    await assert.rejects(db.execute('INSERT INTO backlink_poster_uses (poster_id, site_id) SELECT poster_id, site_id FROM backlink_poster_uses LIMIT 1'),/UNIQUE/,'a poster never goes twice to one website');
    assert.equal(st.history.length,2);

    // Staff enables a public form later on the same posting day.
    const pending = await db.queryOne("SELECT id, design_key, image_hash, poster_path FROM backlink_daily_posters WHERE day_key='2026-12-07' AND slot=2");
    const publicForm=await reg.BacklinkRegistry.create({name:'Public form',url:'https://public.example.lk/',publish_config:cfg},'t');
    const needsProfile=await reg.BacklinkRegistry.create({name:'Requires a profile',url:'https://profile.example.lk/',publish_config:{...cfg,fields:{'#phone':'profile.phone'}}},'t');
    for (const site of [publicForm,needsProfile]) { await reg.BacklinkRegistry.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[site.id]); }
    st=await S.status(mon);
    assert.deepEqual(st.eligible_sites.map(s=>s.id),[publicForm.id]);
    assert.equal(st.today_done,false);
    assert.equal((await S.tick('t',false,mon)).made,1,'one open slot received a poster');
    assert.equal((await S.tick('t',false,mon)).made,0,'a subsequent pass leaves the batch alone');
    st=await S.status(mon);
    assert.deepEqual(st.today_posters.map(r=>r.status),['assigned','assigned','no_site']);
    assert.equal(st.today_posters[1].site_id,publicForm.id);
    assert.equal(st.today_posters[1].run_status,'pending_approval');
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM backlink_posters')).n,3,'the new website got a saved poster, none was generated');
    assert.ok((await db.queryOne('SELECT poster_id FROM backlink_daily_posters WHERE id=?',[pending.id])).poster_id);

    // One listing per website: a live submission removes the site for good.
    const c1=(await content.BacklinkContent.list({siteId:ids[0]}))[0];
    await db.execute("INSERT INTO backlink_publications (site_id, content_id, mode, status, idempotency_key) VALUES (?, ?, 'live', 'SUBMITTED_PENDING_REVIEW', 'k1')",[ids[0],c1.id]);
    const later=new Date('2026-12-21T05:30:00Z');
    assert.ok(!(await S.status(later)).eligible_sites.some(x=>x.id===ids[0]),'no second listing on a one-listing site');

    // Pure counts.
    const k=sch.dailyCounts([{status:'assigned',site_id:1,poster_path:'a',publication_status:'PUBLISHED',live_url:'https://x'},{status:'assigned',site_id:2,poster_path:'b',publication_status:'SUBMITTED_PENDING_REVIEW'},{status:'no_site',poster_path:'c'}]);
    assert.equal(k.live_verified,0); assert.equal(k.submitted_waiting_site,2); assert.equal(k.no_website,1); assert.equal(k.posters_generated,3);
    const pubs=require('./dist/services/backlinks/publishers.js');
    assert.equal(pubs.phoneIntl('777120156'),'+94 77 712 0156');
    assert.equal(pubs.phoneIntl('0777120156'),'+94 77 712 0156');
    assert.equal(pubs.phoneIntl('+94 77 712 0156'),'+94 77 712 0156');
    assert.equal(pubs.phoneE164('0777120156'),'+94777120156');
    assert.equal(pubs.phoneE164('+94 77 712 0156'),'+94777120156');
    assert.equal(pubs.phoneIntl('12345'),'12345');
    assert.equal(pubs.phoneLocal('777120156'),'0777120156');
    assert.equal(pubs.phoneLocal('+94 77 712 0156'),'0777120156');
    assert.equal(pubs.oneListing({}),true); assert.equal(pubs.oneListing({one_listing:false}),false);
  `));
});

test('scheduler drains only its due publications after a restart and respects retry timing', () => {
  ok(run(`
    const { BacklinkSchedule }=require('./dist/services/backlinks/schedule.js');
    const site=await reg.BacklinkRegistry.create({name:'Directory',url:'https://directory.example.lk'},'t');
    const ad=await content.BacklinkContent.generate(site.id,{kind:'company_profile',withPoster:false},'t');
    const rows=[
      ['manual','test','QUEUED',null,false],
      ['scheduled','test','QUEUED',null,true],
      ['retry','test','RETRY','2999-01-01 00:00:00',true],
      ['paused-live','live','QUEUED',null,true],
      ['manual-stale','test','PUBLISHING',null,false],
      ['scheduled-stale','test','PUBLISHING',null,true],
    ];
    for(const [key,mode,status,next,scheduled] of rows){
      const row=await db.execute('INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key,next_attempt_at) VALUES (?,?,?,?,?,?)',[site.id,ad.id,mode,status,key,next]);
      if(scheduled) await db.execute("INSERT INTO backlink_schedule_runs (week_key,site_id,content_id,publication_id,status) VALUES ('2026-W50',?,?,?,'queued')",[site.id,ad.id,row.lastInsertRowid]);
    }
    await db.execute("UPDATE backlink_publications SET claimed_at='2020-01-01 00:00:00', attempt_count=1 WHERE status='PUBLISHING'");
    worker.BacklinkWorker.processOne=async(id)=>{
      await db.execute("UPDATE backlink_publications SET status='DRY_RUN' WHERE id=?",[id]);
      return 'dry_run';
    };
    const statuses = async()=> (await db.queryAll('SELECT status, attempt_count FROM backlink_publications ORDER BY id')).map(r=>[r.status,r.attempt_count]);
    await BacklinkSchedule.sync('t');
    assert.deepEqual(await statuses(),[['QUEUED',0],['DRY_RUN',1],['RETRY',0],['QUEUED',0],['PUBLISHING',1],['NEEDS_REVIEW',1]]);
    await db.execute("UPDATE backlink_publications SET next_attempt_at='2020-01-01 00:00:00' WHERE idempotency_key='retry'");
    await BacklinkSchedule.sync('t');
    await BacklinkSchedule.sync('t');
    assert.deepEqual(await statuses(),[['QUEUED',0],['DRY_RUN',1],['DRY_RUN',1],['QUEUED',0],['PUBLISHING',1],['NEEDS_REVIEW',1]]);
  `));
});

// Four local directory websites with a real listing form (title, description,
// link, poster upload). Records what each one received.
function directoryServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(body); };
    if (url.pathname === '/ip') return send(200, JSON.stringify({ ip: '127.0.0.1' }), { 'content-type': 'application/json' });
    const m = /^\/dir(\d)\/(add|thanks)$/.exec(url.pathname);
    if (!m) return send(404, 'not found');
    if (m[2] === 'thanks') return send(200, '<div id="ok">Thank you. Your listing is pending review.</div>');
    if (req.method === 'GET') return send(200, `<form method="post" enctype="multipart/form-data" action="/dir${m[1]}/add"><input id="t" name="title"><textarea id="d" name="description"></textarea><input id="u" name="url"><input type="file" id="f" name="poster"><button id="go" type="submit">Submit listing</button></form>`);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const text = body.toString('latin1');
      const start = body.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
      const end = body.indexOf(Buffer.from([0xff, 0xd9]), start);
      received.push({ dir: Number(m[1]), title: /name="title"\r\n\r\n([^\r]*)/.exec(text)?.[1] || '', url: /name="url"\r\n\r\n([^\r]*)/.exec(text)?.[1] || '',
        jpeg: start >= 0 ? createHash('sha256').update(body.subarray(start, end + 2)).digest('hex') : null });
      send(302, '', { location: `/dir${m[1]}/thanks` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, received, base: `http://127.0.0.1:${server.address().port}` })));
}

test('scheduled posters prepare accounts and skip sites that cannot sign in', () => {
  ok(run(`
    const { BacklinkAccounts } = require('./dist/services/backlinks/register.js');
    const { BacklinkSchedule } = require('./dist/services/backlinks/schedule.js');
    const attempted = [];
    BacklinkAccounts.ensure = async (id) => {
      attempted.push(id);
      return { status: id === 1 ? 'needs_human' : 'signed_in' };
    };
    for (const n of [1, 2]) {
      const url = 'https://directory' + n + '.example.lk/';
      const site = await reg.BacklinkRegistry.create({name: 'Directory ' + n, url,
        login_url: url + 'login', publish_config: {url: url + 'new', fields: {'#url': 'url'}, file_selector: '#poster', submit_selector: '#go'}}, 't');
      await cred.BacklinkCredentials.setForSite(site.id, {secret: {username: 'team@example.lk', password: 'fixture'}}, 't');
      await reg.BacklinkRegistry.setAutomationPolicy(site.id, 'browser_permitted', undefined, true, 't');
      await db.execute('UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?',[site.id]);
    }
    await BacklinkSchedule.update({enabled: true, daily_posters: 1, auto_approve: false}, 't');
    const fri = new Date('2026-12-04T05:30:00Z');
    await BacklinkSchedule.tick('t', false, fri);
    assert.deepEqual(attempted, [1, 2]);
    const state = await BacklinkSchedule.status(fri);
    assert.equal(state.today_posters[0].site_id, 2);
    assert.equal(state.today_counts.waiting_approval, 1);
    assert.equal((await db.queryAll('SELECT id FROM backlink_publications')).length, 0);
  `));
});

test('end to end: 3 ads go to 3 websites, one each, only after approval; the next day reuses a saved poster for the remaining website', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const fx = await directoryServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenderhub-e2e-posters-'));
  try {
    const r = await runAsync(`
      const sch=require('./dist/services/backlinks/schedule.js');
      const content=require('./dist/services/backlinks/content.js');
      const S=sch.BacklinkSchedule;
      const ids=[];
      for (const n of [1,2,3,4]) {
        const cfg={url:'${fx.base}/dir'+n+'/add',no_login:true,fields:{'#t':'title','#d':'description','#u':'url'},file_selector:'#f',submit_selector:'#go',success_selector:'#ok'};
        const site=await reg.BacklinkRegistry.create({name:'Directory '+n,url:'https://directory'+n+'.example.lk/',publish_config:cfg},'t');
        await reg.BacklinkRegistry.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[site.id]);
        ids.push(site.id);
      }
      await S.update({enabled:true,daily_posters:3,auto_approve:false},'staff#admin');
      const fri=new Date('2026-12-04T05:30:00Z');
      const made=await S.tick('t',false,fri);
      assert.equal(made.made,3,made.note);
      // Nothing is sent before approval.
      assert.equal((await db.queryAll("SELECT id FROM backlink_publications")).length,0);
      for (const c of await content.BacklinkContent.list({status:'PENDING_APPROVAL'})) await content.BacklinkContent.approve(c.id,'staff#reviewer');
      await S.sync('t');
      const st=await S.status(fri);
      assert.deepEqual(st.today_posters.map(p=>p.publication_status),['SUBMITTED_PENDING_REVIEW','SUBMITTED_PENDING_REVIEW','SUBMITTED_PENDING_REVIEW'],JSON.stringify(st.today_posters.map(p=>[p.status,p.run_status,p.detail])));
      assert.equal(st.today_counts.submitted_waiting_site,3); assert.equal(st.today_counts.live_verified,0,'not live until the listing URL is verified');
      const rows=await db.queryAll("SELECT site_id, image_hash FROM backlink_daily_posters WHERE day_key='2026-12-04' ORDER BY slot");
      console.log('POSTERS '+JSON.stringify(rows.map(r=>({site:r.site_id,hash:r.image_hash}))));
      // Advance the worker clock too. The daily quota is keyed to the actual send date.
      const RealDate=Date;
      global.Date=class extends RealDate {
        constructor(...args){super(...(args.length?args:[RealDate.now()+3*86400000]));}
        static now(){return RealDate.now()+3*86400000;}
      };
      // Monday: the three are used (one listing each), so only directory 4 gets a poster.
      const mon=new Date('2026-12-07T05:30:00Z');
      await S.tick('t',false,mon);
      for (const c of await content.BacklinkContent.list({status:'PENDING_APPROVAL'})) await content.BacklinkContent.approve(c.id,'staff#reviewer');
      await S.sync('t');
      const st2=await S.status(mon);
      assert.deepEqual(st2.today_posters.map(p=>p.status),['assigned','no_site','no_site']);
      assert.equal(st2.today_posters[0].site_id,ids[3]);
      assert.equal(st2.today_posters[0].publication_status,'SUBMITTED_PENDING_REVIEW');
      const more=await db.queryAll("SELECT site_id, image_hash FROM backlink_daily_posters WHERE day_key='2026-12-07' AND site_id IS NOT NULL");
      console.log('POSTERS '+JSON.stringify(more.map(r=>({site:r.site_id,hash:r.image_hash}))));
    `, `CONFIG.BACKLINK_EGRESS_CHECK_URL='${fx.base}/ip'; CONFIG.BACKLINK_MODE='live'; CONFIG.POSTERS_DIR=${JSON.stringify(dir)};`);
    assert.equal(r.status, 0, r.stderr);
    // What the websites actually received: 4 submissions, 4 different websites, 4 different posters.
    assert.equal(fx.received.length, 4, JSON.stringify(fx.received));
    assert.deepEqual(fx.received.map((x) => x.dir).sort(), [1, 2, 3, 4], 'one submission per website');
    assert.ok(fx.received.every((x) => x.jpeg), 'every submission carried a JPEG poster');
    // Day 1 renders 3 new posters; day 2 reuses a saved poster for the fourth website instead of rendering another.
    assert.equal(new Set(fx.received.map((x) => x.jpeg)).size, 3, 'a saved poster is reused for a new website');
    assert.ok(fx.received.every((x) => x.url.startsWith('https://tenderhub.lk')), 'every listing links to tenderhub.lk');
    assert.ok(fx.received.every((x) => x.title.length > 10));
  } finally { fx.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('read-page tries the terms pages, flags rules against bots and stays on the site domain', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const server = http.createServer((req, res) => {
    const pad = ' Lorem ipsum dolor sit amet, consectetur adipiscing elit.'.repeat(12);
    if (req.url === '/terms-of-service') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(`<h1>Terms</h1><p>${pad}</p><p>You may not access the website via any automated means, including bots.</p><p>Featured listing $19 one-time.</p>`); }
    if (req.url === '/about') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<p>Automated submissions are permitted. Free listings. No account needed.</p>'); }
    res.writeHead(404); res.end('nope');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await runAsync(`
      const { readSitePage } = require('./dist/services/backlinks/form-inspect.js');
      const site = await reg.BacklinkRegistry.create({ name: 'Dir', url: '${base}/' }, 't');
      const t = await readSitePage(site.id, undefined, 't');
      assert.equal(t.url, '${base}/terms-of-service');
      const flags = t.flags.map((f) => f.flag);
      assert.ok(flags.includes('forbids_automation'), JSON.stringify(t.flags));
      assert.ok(flags.includes('paid'));
      assert.ok(t.tried.length >= 2, 'tried /terms first');
      const a = await readSitePage(site.id, '/about', 't');
      assert.deepEqual(a.flags, []);
      await assert.rejects(readSitePage(site.id, 'https://evil.example.com/terms', 't'), /must be on/);
    `);
    assert.equal(r.status, 0, r.stderr);
  } finally { server.close(); }
});

test('a form the site refuses (validation error) is recorded as failed, not as submitted', { skip: !browserAvailable && 'no Chromium/Edge installed' }, async () => {
  const form = (err) => `<form method="post" action="/add">${err ? '<p class="err">Please fix the highlighted fields before submitting.</p>' : ''}<input id="t" name="title"><input id="u" name="url"><button id="go" type="submit">Submit for review</button></form>`;
  const server = http.createServer((req, res) => {
    if (req.url === '/ip') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ip":"127.0.0.1"}'); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(form(req.method === 'POST'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await runAsync(`
      const content=require('./dist/services/backlinks/content.js');
      const worker=require('./dist/services/backlinks/worker.js');
      const site=await reg.BacklinkRegistry.create({name:'Strict',url:'https://strict.example.lk/',publish_config:{url:'${base}/add',no_login:true,fields:{'#t':'title','#u':'url'},submit_selector:'#go'}},'t');
      await reg.BacklinkRegistry.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[site.id]);
      const c=await content.BacklinkContent.generate(site.id,{kind:'company_profile'},'t');
      await content.BacklinkContent.approve(c.id,'staff#reviewer');
      const pub=await worker.BacklinkWorker.queue(c.id,'live','staff#reviewer');
      await worker.BacklinkWorker.runDue(1,'t');
      const row=await db.queryOne('SELECT status,last_error FROM backlink_publications WHERE id=?',[pub.id]);
      assert.notEqual(row.status,'SUBMITTED_PENDING_REVIEW',row.last_error);
      assert.match(row.last_error||'',/refused the form/);
    `, "CONFIG.BACKLINK_MODE='live';");
    assert.equal(r.status, 0, r.stderr);
  } finally { server.close(); }
});
