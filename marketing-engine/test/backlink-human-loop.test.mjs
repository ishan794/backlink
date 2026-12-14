import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('Human loop: workflow learning stores structure only, queue respects two browsers, first live post needs approval',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'human-loop-'));
 try{
 const login='<form action="/home"><label for="em">Email</label><input id="em" name="email" type="email" style="position:absolute;left:20px;top:20px;width:200px;height:30px"><label for="pw">Password</label><input id="pw" name="password" type="password" style="position:absolute;left:20px;top:70px;width:200px;height:30px"><button id="go" type="submit" style="position:absolute;left:20px;top:120px;width:150px;height:40px">Sign in</button></form>';
 const script=`
 const assert=require('node:assert/strict');const http=require('node:http');
 const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_CREDENTIAL_KEY='k'.repeat(40);
 const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
 const {ChromiumVerification:V}=require('./dist/services/backlinks/chromium-verification.js');
 const {BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';
 const H=require('./dist/services/backlinks/human-loop.js');const W=require('./dist/services/backlinks/workflow-learning.js');
 const {needsFirstLiveApproval}=require('./dist/services/backlinks/first-approval.js');
 const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');if(req.url.startsWith('/home')){res.setHeader('Set-Cookie','sid=1;path=/');res.end('<a href="/logout">Sign out</a><p>Dashboard</p>');}else{res.end(${JSON.stringify(login)});}});
 (async()=>{
 await new Promise(r=>server.listen(0,r));const base='http://127.0.0.1:'+server.address().port;
 const site=await R.create({name:'Fixture',url:base,login_url:base+'/login'},'test');
 // Workflow learning: a person types and signs in; only structure is kept.
 let s=await V.open(site.id,'staff#a');
 await V.input(s.session_id,{type:'click',x:60,y:35});await V.input(s.session_id,{type:'text',text:'person@example.org'});
 await V.input(s.session_id,{type:'click',x:60,y:85});await V.input(s.session_id,{type:'text',text:'SECRET-pw-9x'});
 await V.input(s.session_id,{type:'click',x:60,y:140});await new Promise(r=>setTimeout(r,600));
 const done=await V.complete(s.session_id,'staff#a');assert.equal(done.session_saved,true);assert.equal(done.signed_in,true);
 const row=await db.queryOne('SELECT * FROM backlink_workflows WHERE site_id=?',[site.id]);
 assert.equal(row.session_saved,1);assert.doesNotMatch(row.steps_json,/SECRET-pw-9x|person@example\.org|sid=/);
 const steps=JSON.parse(row.steps_json);assert.equal(steps[0].role,'login');assert(steps[0].fields.some(f=>f.selector==='#pw'&&f.human_only));
 assert.equal(steps[steps.length-1].role,'signed_in');
 // An unfinished later attempt does not replace the verified workflow.
 s=await V.open(site.id,'staff#b');await V.close(s.session_id);
 assert.equal((await db.queryOne('SELECT session_saved FROM backlink_workflows WHERE site_id=?',[site.id])).session_saved,1);
 assert.equal((await W.reviewWorkflow(site.id,'staff#a')).status,'reviewed');
 // Queue: three sites, two browsers; closing one opens the next.
 const port=server.address().port;const mk=(n,h)=>R.create({name:n,url:'http://'+h+':'+port,login_url:'http://'+h+':'+port+'/login'},'test');const b=await mk('B','127.0.0.2');const c=await mk('C','127.0.0.3');
 const d=await mk('D','127.0.0.4');
 const q=await V.startQueue([b.id,c.id,d.id],'staff#a');assert.equal(q.open.length,2);assert.deepEqual(q.queue,[d.id]);
 await V.close(q.open[0].session_id);for(let i=0;i<60&&!V.list().open.some(o=>o.site_id===d.id);i++)await new Promise(r=>setTimeout(r,500));
 const after=V.list();assert.equal(after.open.length,2);assert(after.open.some(o=>o.site_id===d.id));assert.equal(after.queue.length,0);
 for(const o of after.open)await V.close(o.session_id);
 // First live post needs approval; approval needs a test fill with a screenshot.
 assert.equal(await needsFirstLiveApproval(await R.get(site.id)),true);
 await db.execute("UPDATE backlink_sites SET automation_policy='browser_permitted' WHERE id=?",[site.id]);
 await assert.rejects(()=>H.approveFirstLive(site.id,'staff#a'),e=>e.status===409);
 const ov=await H.humanOverview();assert(ov.approvals.some(a=>a.site_id===site.id));assert(ov.sessions.some(x=>x.site_id===site.id));
 assert.equal(JSON.stringify(ov).includes('state_cipher'),false);
 // Classification of the person step.
 assert.equal(H.classifyHumanStep({notes:'Google sign-in only. Owner must sign in.',login_status:'untested'}).kind,'google_sign_in');
 assert.equal(H.classifyHumanStep({notes:'x',challenge_status:'turnstile'}).kind,'security_check');
 assert.equal(H.classifyHumanStep({notes:'x',login_status:'success'},{status:'expired'}).kind,'session_expired');
 assert.equal(H.classifyHumanStep({notes:'ok',login_status:'success',challenge_status:'none'}),null);
 await assert.rejects(()=>H.setHumanStep(site.id,'bypass','', 'staff#a'),e=>e.status===400);
 assert.equal((await H.forgetSession(site.id,'staff#a')).removed,true);
 server.close();process.exit(0);
 })().catch(e=>{console.error(e.stack);server.close();process.exit(1)});`;
 const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:90000});assert.equal(result.status,0,result.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
