import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('identification verifies pending listing, notifies once, and detects lost link', () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-id-'));
 try {
 const script=`
 const assert=require('node:assert/strict');
 const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'test.db'))};
 const db=require('./dist/db/database.js');
 const axios=require('axios').default;
 const {PublicationIdentification:I}=require('./dist/services/backlinks/identification.js');
 const {BacklinkMonitor:M}=require('./dist/services/backlinks/monitor.js');
 let live=true;
 axios.get=async(url)=>({status:url.endsWith('robots.txt')?404:200,headers:{},data:url.endsWith('sitemap.xml')?'<loc>https://directory.example/list/tenderhub</loc>':url.includes('/list/')?(live?'<a href="https://tenderhub.lk/">TenderHub</a>':'Removed'):'<a href="/list/tenderhub">TenderHub</a>'});
 (async()=>{
 await db.getDb();
 await db.execute("INSERT INTO backlink_sites (name,url,domain) VALUES ('Directory','https://directory.example/','directory.example')");
 await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status) VALUES (1,'TenderHub','Description','TenderHub','https://tenderhub.lk','hash','APPROVED')");
 await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (1,1,'live','SUBMITTED_PENDING_REVIEW','unique')");
 const r=await I.runDue();assert.equal(r.active,1);
 let status=await I.status();assert.equal(status.publications[0].link_status,'LIVE');assert.equal(status.publications[0].status,'PUBLISHED');assert.equal(status.notifications.length,1);
 await M.check(1);assert.equal((await I.status()).notifications.length,1);
 live=false;assert.equal((await M.check(1)).status,'PENDING');await M.check(1);status=await I.status();assert.equal(status.publications[0].link_status,'LOST');assert.equal(status.notifications[0].action,'LINK_LOST');
 assert.equal(status.notifications.length,1);
 assert.equal((await M.runDue(25,6)).checked,0);
 await db.execute("UPDATE backlink_links SET last_checked_at = datetime('now','-2 hours'),next_check_at=datetime('now','-1 hour') WHERE id=1");
 live=true;assert.equal((await M.runDue(25,6)).checked,1);
 status=await I.status();assert.equal(status.publications[0].link_status,'LIVE');assert.equal(status.notifications.length,1);assert.equal(status.notifications[0].action,'LINK_ACTIVE');
 await db.execute("INSERT INTO audit_logs (entity_type,entity_id,action,actor,payload_json) VALUES ('backlink_link','999','LINK_LOST','SYSTEM','{}')");
 assert.equal((await I.status()).notifications.length,1);
 await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (1,1,'live','NEEDS_REVIEW','blocked')");
 await db.execute("INSERT INTO backlink_publications (site_id,content_id,mode,status,idempotency_key) VALUES (1,1,'test','DRY_RUN','dry')");
 axios.get=async(url)=>({status:200,headers:{},data:url.endsWith('robots.txt')?'User-agent: *\\nDisallow: /':'<a href="https://tenderhub.lk/">TenderHub</a>'});
 await I.runDue();status=await I.status();
 assert.equal(status.publications.length,2);
 assert.equal(status.publications[0].status,'NEEDS_REVIEW');
 assert.equal(JSON.parse(status.publications[0].identification_json).state,'UNVERIFIABLE');
 assert.equal(status.notifications.length,1);
 process.exit(0);
 })().catch(e=>{console.error(e);process.exit(1)});`;
 const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:30000});
 assert.equal(result.status,0,result.stderr);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
