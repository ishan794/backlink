import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runScript(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlink-1064-'));
  try {
    const script = `const assert=require('node:assert/strict');
      const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir, 'engine.db'))};CONFIG.BACKLINK_MODE='live';CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, 'posters'))};
      const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
      (async()=>{await db.getDb();${body};process.exit(0);})().catch(e=>{console.error(e.stack);process.exit(1)});`;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('one listing per website is enforced by a database lock; failed listings free it; pending is never resubmitted', () => {
  runScript(`
    const {SiteLocks}=require('./dist/services/backlinks/locks.js');
    const {BacklinkContent:C}=require('./dist/services/backlinks/content.js');
    const {BacklinkWorker:W}=require('./dist/services/backlinks/worker.js');
    const cfg={url:'https://x.example/add',no_login:true,fields:{'#t':'title'},submit_selector:'#go'};
    const site=await R.create({name:'Dir',url:'https://dir.example',publish_config:cfg},'t');
    await R.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');
    const add=async(h)=>(await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status) VALUES (?,'TenderHub','Tenders in Sri Lanka','TenderHub','https://tenderhub.lk/',?,'APPROVED')",[site.id,h])).lastInsertRowid;
    const first=await W.queue(await add('a'),'live','t');
    assert.equal(first.status,'QUEUED');
    assert.equal(await SiteLocks.count(),1);
    await assert.rejects(W.queue(await add('b'),'live','t'),/accepts one listing/,'a second listing is refused while the first is pending');
    await assert.rejects(db.execute('INSERT INTO backlink_site_locks (site_id,publication_id) VALUES (?,999)',[site.id]),/UNIQUE|constraint/i);
    await db.execute("UPDATE backlink_publications SET status='SUBMITTED_PENDING_REVIEW' WHERE id=?",[first.id]);
    await assert.rejects(W.queue(await add('c'),'live','t'),/accepts one listing/,'a submitted listing still holds the website');
    await db.execute("UPDATE backlink_publications SET status='FAILED' WHERE id=?",[first.id]);
    const second=await W.queue(await add('d'),'live','t');
    assert.equal(second.status,'QUEUED','a failed listing frees the website for a fixed retry');
    await assert.rejects(W.retry(first.id,'t'),/accepts one listing/,'the old failed one cannot be retried while the new one is pending');
    await db.execute("UPDATE backlink_publications SET live_url='https://dir.example/l/1' WHERE id=?",[second.id]);
    await assert.rejects(db.execute("UPDATE backlink_publications SET live_url='https://dir.example/l/1' WHERE id=?",[first.id]),/UNIQUE|constraint/i,'a listing URL is recorded once');
  `);
});

test('daily job lease: only one holder at a time, expired leases are taken over', () => {
  runScript(`
    const {JobLock}=require('./dist/services/backlinks/locks.js');
    const now=new Date('2026-12-11T00:00:00Z');
    assert.equal(await JobLock.acquire('daily','a',60000,now),true);
    assert.equal(await JobLock.acquire('daily','b',60000,now),false,'a second run is refused');
    assert.equal(await JobLock.acquire('daily','b',60000,new Date(now.getTime()+120000)),true,'an expired lease (crashed run) is taken over');
    await JobLock.release('daily','b');
    assert.equal(await JobLock.acquire('daily','c',60000,now),true);
  `);
});

test('excluded websites keep their history and are never rediscovered; staff sources are checked for life and duplicates', () => {
  runScript(`
    const axios=require('axios');
    axios.get=async(url)=>url.endsWith('/robots.txt')?{status:404,data:''}:url.includes('down-site.lk')?{status:404,data:'gone'}:url.includes('parked-site.lk')?{status:200,data:'Buy this domain'}:url.includes('list-host.lk')?{status:200,data:'Sites:\\nhttps://new-two.lk/add\\nhttps://known-site.lk/\\nhttps://new-two.lk/other'}:{status:200,data:'<html>ok</html>'};
    const {DiscoverySources:D,urlsInList,cleanSourceUrl}=require('./dist/services/backlinks/sources.js');
    assert.equal(cleanSourceUrl('http://127.0.0.1/x'),null);assert.equal(cleanSourceUrl('tenderhub.lk'),null);assert.equal(cleanSourceUrl('ikman.lk/post-ad'),'https://ikman.lk/post-ad');
    assert.deepEqual(urlsInList('["https://a-site.lk","https://a-site.lk/x",{"url":"https://b-site.lk"}]'),['https://a-site.lk/','https://b-site.lk/']);
    const known=await R.create({name:'Known',url:'https://known-site.lk'},'t');
    const old=await R.create({name:'Old',url:'https://old-site.lk'},'t');
    await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status) VALUES (?,'T','D','A','https://tenderhub.lk/','h','APPROVED')",[old.id]);
    await R.exclude(old.id,'paid listing','t');
    const kept=await R.get(old.id);assert.ok(kept.excluded_at);assert.equal(kept.enabled,0);
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM backlink_content WHERE site_id=?',[old.id])).n,1,'history is kept');
    const r=await D.add({urls:['https://new-one.lk','https://known-site.lk/x','https://old-site.lk','https://down-site.lk','https://parked-site.lk','not a url'],region:'LK'},'staff#1');
    assert.equal(r.added.length,5);assert.equal(r.skipped.length,1);
    await D.add({urls:['https://list-host.lk/sites.txt'],kind:'list'},'staff#1');
    const out=await D.process('staff#1',20);
    assert.deepEqual(out.added.length,2,'new-one and new-two (from the list) are added');
    assert.equal(out.known,2,'known-site.lk was pasted and is also in the list');assert.equal(out.excluded,1);assert.equal(out.inactive,2);
    const rows=await D.list();
    assert.equal(rows.find(x=>x.url==='https://old-site.lk/').status,'excluded');
    assert.equal(rows.find(x=>x.url==='https://down-site.lk/').status,'inactive');
    const added=await R.get(out.added[0]);assert.equal(added.automation_policy,'manual','nothing is enabled automatically');
    assert.equal((await D.process('staff#1',20)).added.length,0,'a second pass adds nothing new');
  `);
});

test('poster library saves each poster once; site states and overview add up; staff approval is explicit', () => {
  runScript(`
    const fs=require('fs');const path=require('path');
    const {PosterLibrary:P,designText}=require('./dist/services/backlinks/posters.js');
    const {siteState,backlinkOverview}=require('./dist/services/backlinks/overview.js');
    const {BacklinkSchedule:S}=require('./dist/services/backlinks/schedule.js');
    fs.mkdirSync(CONFIG.POSTERS_DIR,{recursive:true});const f=path.join(CONFIG.POSTERS_DIR,'a.jpg');fs.writeFileSync(f,'x');
    assert.match(designText('h0-s0-p0').title,/tender/i);
    const a=await P.register({file:f,hash:'h1',design_key:'h0-s0-p0'});
    const b=await P.register({file:f,hash:'h1',design_key:'h0-s0-p0'});
    assert.equal(a.id,b.id,'the same poster is saved once');
    const site=await R.create({name:'S',url:'https://s.example'},'t');
    assert.equal((await P.pickFor(site.id,'portrait')).id,a.id);
    assert.equal(await P.recordUse(a.id,site.id,null),true);assert.equal(await P.recordUse(a.id,site.id,null),false);
    assert.equal(await P.pickFor(site.id,'portrait'),null,'never the same poster twice on one website');
    const base={excluded:false,enabled:true,liveLink:false,published:false,pending:false,waitingApproval:false,failed:false,needsHuman:false,verdict:null,automated:false,eligible:false};
    assert.equal(siteState({...base,excluded:true,liveLink:true}),'excluded');
    assert.equal(siteState({...base,published:true}),'live');
    assert.equal(siteState({...base,pending:true}),'pending');
    assert.equal(siteState({...base,needsHuman:true}),'manual_action');
    assert.equal(siteState({...base,verdict:'ready_to_map'}),'awaiting_staff');
    assert.equal(siteState({...base,verdict:'blocked'}),'manual_action');
    assert.equal(siteState({...base,verdict:'needs_review'}),'needs_review');
    assert.equal(siteState({...base,paidOnly:true,verdict:'ready_to_map'}),'excluded','a paid-only site is never offered to staff');
    assert.equal(siteState({...base,automated:true,eligible:true}),'available');
    const o=await backlinkOverview();
    assert.equal(o.totals.discovered_websites,1);assert.equal(o.auto_approve,false);assert.equal(o.posters.total,1);
    await assert.rejects(S.approvePending('SYSTEM_SCHEDULE'),/Only staff/,'the engine itself never approves');
    assert.deepEqual(await S.approvePending('staff#reviewer'),{approved:0});
  `);
});
