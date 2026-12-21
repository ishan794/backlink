import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runScript(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlink-200-'));
  try {
    const script = `process.env.BACKLINK_AUTONOMY_TIMER='off';const assert=require('node:assert/strict');
      const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir, 'engine.db'))};CONFIG.BACKLINK_MODE='live';CONFIG.POSTERS_DIR=${JSON.stringify(path.join(dir, 'posters'))};
      const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
      const A=require('./dist/services/backlinks/autonomous.js');
      (async()=>{await db.getDb();${body};process.exit(0);})().catch(e=>{console.error(e.stack);process.exit(1)});`;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 90000 });
    assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('form mapping is built from the form labels; passwords, CAPTCHA, prices and unknown required fields stop it', () => {
  runScript(`
    const f=(fields,submit=[{text:'Submit listing',selector:'#go'}])=>({selector:'#f',fields:fields.map(x=>({visible:true,required:false,type:'text',tag:'input',...x})),submit});
    const good=f([{selector:'#n',label:'Business name',required:true},{selector:'#u',label:'Website URL',type:'url',required:true},{selector:'#d',label:'Description',tag:'textarea',required:true},
      {selector:'#e',label:'Email',type:'email',required:true},{selector:'#p',label:'Phone'},{selector:'#tos',label:'I agree to the terms',type:'checkbox',required:true},
      {selector:'#c',label:'Category',tag:'select',required:true,options:['Select one','Travel','Business Services','Other']},{selector:'#img',label:'Logo',type:'file',accept:'image/*'},
      {selector:'#nl',label:'Subscribe to newsletter',type:'checkbox'}]);
    const m=A.buildFormMapping(good,'https://dir.lk/add');
    assert.ok(m.config,m.error);
    assert.equal(m.config.fields['#n'],'=TenderHub.lk');
    assert.equal(m.config.fields['#u'],'url');
    assert.equal(m.config.fields['#d'],'description');
    assert.equal(m.config.fields['#e'],'account.email');
    assert.equal(m.config.fields['#p'],'profile.phone_local');
    assert.equal(m.config.fields['#c'],'=Business Services');
    assert.deepEqual(m.config.check,['#tos'],'only the terms box is ticked, never the newsletter');
    assert.equal(m.config.logo_selector,'#img');
    assert.equal(m.config.no_login,true); assert.equal(m.config.one_listing,true);
    assert.equal(A.buildFormMapping(good,'https://dir.lk/add',{accept_terms_checkbox:false}).error?.includes('cannot be filled'),true,'a required terms box is not ticked when the owner turned that off');
    assert.match(A.buildFormMapping(f([...good.fields,{selector:'#pw',label:'Password',type:'password',required:true}]),'x').error,/password/);
    assert.match(A.buildFormMapping(f([...good.fields,{selector:'#cap',label:'Enter the captcha',required:true}]),'x').error,/CAPTCHA/);
    assert.match(A.buildFormMapping(f([...good.fields,{selector:'#pr',label:'Price',required:true}]),'x').error,/price/);
    assert.match(A.buildFormMapping(f([...good.fields,{selector:'#q',label:'Favourite colour',required:true}]),'x').error,/cannot be filled/);
    assert.match(A.buildFormMapping(f([{selector:'#n',label:'Name'},{selector:'#d',label:'Description'}]),'x').error,/website field/);
    assert.match(A.buildFormMapping(f(good.fields,[{text:'Sign up',selector:'#s'}]),'x').error,/submit button/);
    assert.ok(A.pickSubmissionForm([{fields:[{visible:true,name:'q',label:'Search'}],submit:[{text:'Search'}]},good]),'the submission form is picked, not the search box');
  `);
});

test('policy review: excluded, paid, hand-posted, travel, CAPTCHA, account and existing listings are skipped with a reason', () => {
  runScript(`
    const ev=(site,cand,listing=false)=>A.Autonomy.evaluate({enabled:1,automation_policy:'manual',name:'Lanka Directory',domain:'dir.lk',category:'LK directory',...site},cand,listing);
    assert.equal(ev({},{verdict:'ready_to_map'}).action,'configure');
    assert.equal(ev({excluded_at:'2026-12-11',excluded_reason:'owner'},{verdict:'ready_to_map'}).action,'skip');
    assert.equal(ev({cost:'Paid'},{verdict:'ready_to_map'}).action,'skip');
    assert.match(ev({notes:'2026-12-11 PENDING (posted by hand 10 Dec, DO NOT POST AGAIN)'},{verdict:'ready_to_map'}).reason,/by hand/);
    assert.match(ev({},{verdict:'ready_to_map'},true).reason,/one listing/);
    assert.match(ev({name:'Lanka Travel Ads'},{verdict:'ready_to_map'}).reason,/travel/);
    assert.match(ev({},{verdict:'needs_review',verdict_reason:'CAPTCHA mentioned on the site.'}).reason,/never bypassed/);
    assert.match(ev({},{verdict:'needs_review',verdict_reason:'An account is needed. Sign-up needs staff OK.'}).reason,/not created/);
    assert.match(ev({},{verdict:'needs_review',verdict_reason:'The terms mention a badge or link back.'}).reason,/badge/);
    assert.equal(ev({},{verdict:'needs_review',verdict_reason:'No usable website submission form found. Locate the actual submit page and check its rules.'}).action,'find_form');
    assert.equal(ev({},{verdict:'blocked',verdict_reason:'The terms forbid bots or automated submissions.'}).action,'skip');
    assert.equal(ev({automation_policy:'browser_permitted'},{verdict:'ready_to_map'}).action,'automated');
    assert.equal(ev({login_status:'needs_human'},{verdict:'ready_to_map'}).action,'skip');
    assert.equal(ev({},null).action,'check');
    assert.equal(ev({},{verdict:'needs_review',verdict_reason:'No submit form on the main page. The submit page must be found first.'}).action,'find_form');
    assert.match(ev({domain:'gitlab.com',name:'gitlab.com',category:'Profile'},{verdict:'ready_to_map'}).reason,/Large platform/);
    assert.match(ev({domain:'ft.lk',name:'Daily FT',category:'LK news (pitch)'},{verdict:'ready_to_map'}).reason,/spam/);
    assert.match(ev({domain:'x.lk',name:'X',category:'Partnership'},{verdict:'ready_to_map'}).reason,/spam/);
    assert.equal(ev({domain:'slpages.lk',name:'SLPages.lk',category:'LK directory'},{verdict:'ready_to_map'}).action,'configure');
    assert.equal(ev({domain:'saasplace.io',name:'SaaS Place',category:'Startup directory'},{verdict:'ready_to_map'}).action,'configure');
    assert.match(ev({domain:'odd.com',name:'Odd',category:'Misc'},{verdict:'ready_to_map'}).reason,/unclear/);
  `);
});

test('owner authorization, policy approval and the emergency stop', () => {
  runScript(`
    const {BacklinkContent:C}=require('./dist/services/backlinks/content.js');
    const {BacklinkWorker:W}=require('./dist/services/backlinks/worker.js');
    const {BacklinkSchedule:S}=require('./dist/services/backlinks/schedule.js');
    const {emergencyStopped}=require('./dist/services/backlinks/autonomy-stop.js');
    let st=await A.Autonomy.state();
    assert.equal(st.active,false,'off by default after the upgrade');
    const site=await R.create({name:'Dir',url:'https://dir.lk'},'t');
    const add=async(h,status='PENDING_APPROVAL',title='TenderHub.lk - Sri Lanka tender notices',desc='TenderHub.lk lists Sri Lankan government and private tender notices with daily alerts.')=>(await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status) VALUES (?,?,?,'TenderHub','https://tenderhub.lk/',?,?)",[site.id,title,desc,h,status])).lastInsertRowid;
    const c1=await add('a');
    assert.equal((await A.Autonomy.approveIfAllowed(c1,site)).approved,false,'nothing is approved while autonomy is off');
    assert.equal((await C.get(c1)).status,'PENDING_APPROVAL');
    await assert.rejects(A.Autonomy.authorize('yes please','staff#owner'),/Type exactly/);
    st=await A.Autonomy.authorize(A.CONFIRM_PHRASE,'staff#owner');
    assert.equal(st.active,true); assert.equal(st.authorized_by,'staff#owner'); assert.equal(st.policy_version,A.POLICY_VERSION);
    const r1=await A.Autonomy.approveIfAllowed(c1,site);
    assert.equal(r1.approved,true);
    assert.match((await C.get(c1)).approved_by,/^policy:autonomy-policy-v1 \\(authorized by staff#owner/);
    const bad=await add('b','PENDING_APPROVAL','Hi','short text');
    const r2=await A.Autonomy.approveIfAllowed(bad,site);
    assert.equal(r2.approved,false); assert.match(r2.reason,/too short|does not name/);
    const paid=await add('c');
    assert.equal((await A.Autonomy.approveIfAllowed(paid,{...site,cost:'Paid'})).approved,false,'paid-only sites are never approved');
    // Emergency stop: live submissions wait, nothing is lost.
    await R.update(site.id,{publish_config:{url:'https://dir.lk/add',no_login:true,fields:{'#t':'title'},submit_selector:'#go'}},'t');
    await db.execute("INSERT INTO backlink_discovery_candidates (site_id, stage, verdict) VALUES (?, 'checked', 'ready_to_map')",[site.id]);
    await R.setAutomationPolicy(site.id,'browser_permitted',undefined,true,'t');
    const pub=await W.queue(c1,'live','t');
    st=await A.Autonomy.stop('testing the stop','staff#owner');
    assert.equal(st.emergency_stop,true); assert.equal(st.active,false); assert.equal(await emergencyStopped(),true);
    const ran=await W.runDue(5,'t');
    assert.equal(ran.processed,0,'no live submission runs during the stop');
    assert.equal((await db.queryOne('SELECT status FROM backlink_publications WHERE id=?',[pub.id])).status,'QUEUED','the queued item waits');
    assert.match((await S.tick('t',true)).note,/Emergency stop/);
    assert.match((await A.Autonomy.cycle('t',true)).skipped,/Emergency stop/);
    assert.equal((await A.Autonomy.approveIfAllowed(await add('d'),site)).approved,false,'no policy approval during the stop');
    st=await A.Autonomy.resume('staff#owner');
    assert.equal(st.emergency_stop,false); assert.equal(st.active,true); assert.equal(await emergencyStopped(),false);
    st=await A.Autonomy.disable('staff#owner');
    assert.equal(st.active,false);
    const audit=(await db.queryAll("SELECT action FROM audit_logs WHERE entity_type='backlink_autonomy' ORDER BY id")).map(r=>r.action);
    assert.deepEqual(audit,['AUTONOMY_AUTHORIZED','EMERGENCY_STOP','EMERGENCY_STOP_CLEARED','AUTONOMY_DISABLED']);
    // Settings are clamped to safe limits.
    st=await A.Autonomy.updateSettings({cycle_minutes:1,configure_per_cycle:50,accept_terms_checkbox:false},'staff#owner');
    assert.equal(st.settings.cycle_minutes,10); assert.equal(st.settings.configure_per_cycle,5); assert.equal(st.settings.accept_terms_checkbox,false);
  `);
});

test('text-only listings are mentions, removed listing pages are expired, neither is a lost link', () => {
  runScript(`
    const axios=require('axios');
    let page={status:200,data:'<html><body><h1>TenderHub.lk - tender alerts</h1><p>Visit tenderhub.lk for notices</p><script>var x="https://tenderhub.lk"</script></body></html>'};
    axios.get=async(url)=>url.endsWith('/robots.txt')?{status:404,headers:{},data:''}:({headers:{},...page});
    const {BacklinkMonitor:M,hasTextMention}=require('./dist/services/backlinks/monitor.js');
    assert.equal(hasTextMention('<script>tenderhub.lk</script><p>nothing</p>'),false,'script text does not count');
    const site=await R.create({name:'Ads',url:'https://ads.lk'},'t');
    let l=await M.track(site.id,'https://ads.lk/ad/1',null,'t');
    assert.equal(l.status,'MENTION'); assert.equal(l.classification,'text'); assert.ok(l.first_seen_at);
    const {backlinkOverview}=require('./dist/services/backlinks/overview.js');
    let t=(await backlinkOverview()).totals;
    assert.equal(t.text_mentions,1); assert.equal(t.lost_links,0);
    page={status:404,data:'not found'};
    l=await M.check(l.id);
    assert.equal(l.status,'EXPIRED','a listing page that is gone after it was seen has expired');
    t=(await backlinkOverview()).totals;
    assert.equal(t.expired_listings,1); assert.equal(t.lost_links,0);
    page={status:200,data:'<a href="https://tenderhub.lk/">TenderHub</a>'};
    const l2=await M.track(site.id,'https://ads.lk/ad/2',null,'t');
    assert.equal(l2.status,'LIVE');
    page={status:200,data:'<p>other business</p>'};
    assert.equal((await M.check(l2.id)).status,'PENDING');
    assert.equal((await M.check(l2.id)).status,'LOST','a live link removed from a page that still exists is lost');
    const {liveLinkRows,posterAdRows,campaignXlsx}=require('./dist/services/backlinks/export.js');
    page={status:200,data:'<p>TenderHub.lk</p>'}; await M.check(l.id);
    const live=await liveLinkRows();
    assert.equal(live.length,1); assert.equal(live[0].link_type,'text mention');
    const ads=await posterAdRows();
    assert.equal(ads.find(a=>a.domain==='ads.lk').state,'Live');
    const x=await campaignXlsx('poster-ads'); assert.equal(x.file.subarray(0,2).toString(),'PK');
  `);
});

test('exclusion and reactivation keep history; daily backups rotate; backoff doubles and is capped', () => {
  runScript(`
    const site=await R.create({name:'Parked',url:'https://parked.lk'},'t');
    await db.execute("INSERT INTO backlink_content (site_id,title,description,anchor_text,target_url,content_hash,status) VALUES (?,'TenderHub','x','TenderHub','https://tenderhub.lk/','h','APPROVED')",[site.id]);
    await R.exclude(site.id,'parked domain','staff#owner');
    let s=await R.get(site.id);
    assert.ok(s.excluded_at); assert.equal(!!s.enabled,false);
    assert.ok(await db.queryOne('SELECT domain FROM backlink_excluded_domains WHERE domain=?',['parked.lk']));
    s=await R.reactivate(site.id,'staff#owner');
    assert.equal(s.excluded_at,null); assert.equal(!!s.enabled,true); assert.equal(s.automation_policy,'manual','automation stays off until configured');
    assert.equal(await db.queryOne('SELECT domain FROM backlink_excluded_domains WHERE domain=?',['parked.lk']),null);
    assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM backlink_content WHERE site_id=?',[site.id])).n,1,'history kept');
    const fs=require('fs'),path=require('path');
    for(let i=0;i<16;i++){await A.Autonomy.backupNow('daily');await new Promise(r=>setTimeout(r,1100));}
    const files=fs.readdirSync(A.Autonomy.backupDir()).filter(f=>f.includes('-daily-'));
    assert.equal(files.length,14,'the newest 14 daily copies are kept');
    const head=fs.readFileSync(path.join(A.Autonomy.backupDir(),files[0])).subarray(0,15).toString();
    assert.equal(head,'SQLite format 3','a backup is a real database file');
    assert.equal((await A.Autonomy.dailyBackup())?.kind,'daily'); assert.equal(await A.Autonomy.dailyBackup(),'already done today');
    assert.equal(A.backoffMs(0,15),15*60000); assert.equal(A.backoffMs(1,15),30*60000); assert.equal(A.backoffMs(3,15),120*60000); assert.equal(A.backoffMs(10,15),4*3600000);
  `);
});

test('a cycle with autonomy off does nothing; a forced cycle records its run and schedules the next one', () => {
  runScript(`
    CONFIG.BACKLINK_DISCOVERY_ENABLED=false;
    assert.match((await A.Autonomy.cycle()).skipped,/off/);
    const {BacklinkMonitor:M}=require('./dist/services/backlinks/monitor.js'); M.runDue=async()=>({checked:0,results:[]});
    const r=await A.Autonomy.cycle('staff#owner',true);
    assert.ok(r.run); assert.ok('schedule' in r.steps || r.errors.some(e=>e.startsWith('schedule')));
    const st=await A.Autonomy.state();
    assert.ok(st.last_cycle_at); assert.ok(st.next_cycle_at); assert.notEqual(st.last_cycle_status,'running');
    const dash=await A.Autonomy.dashboard();
    assert.equal(dash.runs.length,1); assert.equal(dash.confirm_phrase,A.CONFIRM_PHRASE);
    const rev=await A.Autonomy.review();
    assert.equal(typeof rev.counts,'object');
  `);
});
