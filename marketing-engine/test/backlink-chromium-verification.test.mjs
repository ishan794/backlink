import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('Chromium verification preserves human sessions, rejects blocked completion and keeps clearance separate from sign-in',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chromium-verification-'));
 try{
 const script=`
 const assert=require('node:assert/strict');const http=require('node:http');
 const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_CREDENTIAL_KEY='k'.repeat(40);
 const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
 const {ChromiumVerification:V}=require('./dist/services/backlinks/chromium-verification.js');
 const {BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';
 const {savedState}=require('./dist/services/backlinks/browser.js');
 const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');if(req.url.startsWith('/blocked')){res.writeHead(403);res.end('<title>Just a moment...</title><div id="challenge-form">Enable JavaScript and cookies to continue</div>');}else if(req.url.startsWith('/loggedin')){res.setHeader('Set-Cookie','verified=yes;path=/');res.end('<span id="signedin">Signed in</span>');}else{res.end(${JSON.stringify("<form action=\"/loggedin\"><button style=\"position:absolute;left:20px;top:70px;width:150px;height:40px\" type=\"submit\">Sign in</button></form>")});}});
 (async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
 const site=await R.create({name:'Fixture',url:base,login_url:base+'/blocked'},'test');
 let opened=await V.open(site.id,'test');assert.equal((await V.open(site.id,'test')).session_id,opened.session_id);
 await assert.rejects(()=>V.complete(opened.session_id,'test'),e=>e.status===409);
 assert.equal(await savedState(site.id),undefined);
 await V.close(opened.session_id);await assert.rejects(()=>V.status(opened.session_id),e=>e.status===410);
 await R.update(site.id,{login_url:base+'/login'},'test');
 opened=await V.open(site.id,'test');assert((await V.frame(opened.session_id)).length>0);
 await assert.rejects(()=>V.input(opened.session_id,{type:'click',x:-1,y:2}),e=>e.status===400);
 await assert.rejects(()=>V.input(opened.session_id,{type:'key',key:'F12'}),e=>e.status===400);
 let result=await V.complete(opened.session_id,'test');assert.equal(result.session_saved,true);assert.equal(result.signed_in,false);
 assert.equal((await R.get(site.id)).account_status,'none');
 await R.update(site.id,{login_config:{url:base+'/login',success_selector:'#signedin'}},'test');
 opened=await V.open(site.id,'test');await V.input(opened.session_id,{type:'click',x:60,y:90});await new Promise(resolve=>setTimeout(resolve,500));result=await V.complete(opened.session_id,'test');
 assert.equal(result.signed_in,true);assert.equal((await R.get(site.id)).account_status,'active');assert.equal((await R.get(site.id)).challenge_status,'none');
 assert((await savedState(site.id)).cookies.some(c=>c.name==='verified'&&c.value==='yes'));
 assert.equal((await db.queryOne('SELECT state_cipher FROM backlink_sessions WHERE site_id=?',[site.id])).state_cipher.startsWith('v1:'),true);
 server.close();process.exit(0);
 })().catch(e=>{console.error(e.stack);server.close();process.exit(1)});`;
 const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:60000});assert.equal(result.status,0,result.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
