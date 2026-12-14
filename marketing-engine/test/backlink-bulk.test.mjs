import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('selected bulk run publishes only permitted live content, skips duplicates, preserves dry-run queue and tracks blockers',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'backlink-bulk-'));
 try {
 const script=`const assert=require('node:assert/strict');const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_MODE='live';
 const db=require('./dist/db/database.js'),{BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js'),{BacklinkContent:C}=require('./dist/services/backlinks/content.js'),{BacklinkBulk:B}=require('./dist/services/backlinks/bulk.js'),publishers=require('./dist/services/backlinks/publishers.js'),{BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';let published=0,generated=0;
 publishers.publisherFor=site=>site.automation_policy==='api'?{name:'fixture',preflight:async()=>['ready'],publish:async ctx=>{assert.equal(ctx.mode,'live');published++;return {status:'SUBMITTED_PENDING_REVIEW',detail:'Accepted'};}}:null;
 async function content(siteId,status='PENDING_APPROVAL'){const x=await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status,poster_path) VALUES (?,'TenderHub','Sri Lanka tender search','TenderHub','https://tenderhub.lk/',?,?,?)",[siteId,'hash-'+siteId,status,'/fixture/poster.jpg']);return C.get(x.lastInsertRowid);}
 C.generate=async siteId=>{generated++;return content(siteId);};
 async function finish(){for(let i=0;i<100;i++){await B.tick();const s=await B.status();if(!s.active)return s;await new Promise(r=>setTimeout(r,10));}throw Error('Batch did not complete');}
 (async()=>{
 const sites=[];for(const [name,url] of [['Existing','https://existing.example'],['CurlShip','https://curlship.com'],['Blocked','https://blocked.example'],['Unmapped','https://unmapped.example']])sites.push(await R.create({name,url},'test'));
 await R.setAutomationPolicy(sites[1].id,'api','curlship',true,'test');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[sites[1].id]);
 await B.initialize();
 await db.execute('CREATE TABLE IF NOT EXISTS backlink_discovery_candidates (id INTEGER PRIMARY KEY AUTOINCREMENT,site_id INTEGER UNIQUE,stage TEXT,verdict TEXT,verdict_reason TEXT)');
 for(const [i,s] of sites.entries())await db.execute("INSERT INTO backlink_discovery_candidates (site_id,stage,verdict,verdict_reason) VALUES (?,'checked',?,?)",[s.id,i===2?'blocked':'ready_to_map',i===2?'CAPTCHA requires a person':'Form mapping needs confirmation']);
 const existing=await content(sites[0].id,'APPROVED');await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (?,?,'live','SUBMITTED_PENDING_REVIEW','existing')",[sites[0].id,existing.id]);
 const before=await B.targets();assert.equal(before.counts.total,4);assert.equal(before.sites.find(x=>x.site_id===sites[0].id).status,'awaiting_review');assert.equal(before.sites.find(x=>x.site_id===sites[1].id).status,'ready');
 const draft=await content(sites[3].id,'APPROVED');const dry=await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (?,?,'test','QUEUED','dry-existing')",[sites[3].id,draft.id]);
 await assert.rejects(()=>B.start(4,false,'test'),e=>e.status===400);
 await assert.rejects(()=>B.start(4,true,'test',sites.map(s=>s.id)),/not ready to submit/);
 let run=await B.start(4,true,'test');assert.equal(run.run.requested_count,4);const s=await finish();
 assert.equal(s.counts.total,1);assert.equal(s.counts.new_submissions,1);assert.equal(s.counts.blocked||0,0);assert.equal(published,1);assert.equal(generated,1);assert.equal(s.run.status,'completed');
 assert.equal((await db.queryOne('SELECT status FROM backlink_publications WHERE id=?',[dry.lastInsertRowid])).status,'QUEUED');
 const changed=await R.create({name:'Rules changed',url:'https://rules-changed.example'},'test');
 await R.setAutomationPolicy(changed.id,'api','devto',true,'test');await db.execute("UPDATE backlink_sites SET first_live_approved_at=CURRENT_TIMESTAMP WHERE id=?",[changed.id]);
 await db.execute("INSERT INTO backlink_discovery_candidates (site_id,stage,verdict,verdict_reason) VALUES (?,'checked','blocked','Terms now forbid bots.')",[changed.id]);
 assert.equal((await B.targets()).sites.find(x=>x.site_id===changed.id).status,'blocked');
 await assert.rejects(()=>B.start(1,true,'test',[changed.id]),/not ready to submit/);
 assert.equal(generated,1,'a blocked site must not receive a new poster');assert.equal(published,1);
 await assert.rejects(()=>B.start(1,true,'test',[9999]),e=>e.status===400);
 const check=await B.start(1,false,'test',[sites[2].id],true);const checked=await finish();assert.equal(checked.run.action,'check_only');assert.equal(checked.counts.promotable,0);assert.equal(published,1);
 await assert.rejects(()=>B.promote(check.run.id,'test',false),/Approve generated/);
 await assert.rejects(()=>B.promote(check.run.id,'test',true),/No checked websites are ready/);assert.equal(published,1);
 await assert.rejects(()=>B.start(1,true,'test',[sites[1].id]),/not ready to submit/);assert.equal(published,1);
 const legacy=await R.create({name:'Older site',url:'https://older.example',enabled:false},'test');
 assert.equal((await B.targets()).sites.some(x=>x.site_id===legacy.id),true);
 await assert.rejects(()=>B.start(1,true,'test',[legacy.id]),/not ready to submit/);
 await db.execute("INSERT INTO backlink_links (site_id,page_url,status) VALUES (?,?,'LIVE')",[sites[0].id,'https://existing.example/tenderhub']);
 assert.equal((await B.targets()).sites.some(x=>x.site_id===sites[0].id),false);
 await assert.rejects(()=>B.start(1,true,'test',[sites[0].id]),/verified live link/);
 CONFIG.BACKLINK_MODE='test';
 const readOnly=await B.start(1,false,'test',[changed.id],true);
 const readOnlyDone=await finish();
 assert.equal(readOnlyDone.run.id,readOnly.run.id);
 assert.equal(readOnlyDone.run.action,'check_only');
 assert.equal(readOnlyDone.items[0].status,'blocked');
 assert.equal(published,1,'test mode site checks never submit');
 await assert.rejects(()=>B.start(1,true,'test',[sites[1].id]),/Live mode is required/);
 process.exit(0);
 })().catch(e=>{console.error(e.stack);process.exit(1)});`;
 const r=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:60000});assert.equal(r.status,0,r.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
