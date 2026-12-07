import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('login and manual completion reject an unfinished OTP and clear stale challenge after a confirmed login rejection',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'verification-flow-'));
 try {
 const otp='<h1>Enter verification code sent to your email</h1><input name=otp autocomplete=one-time-code>';
 const login='<form method=post><input type=email name=email><input type=password name=password><button type=submit>Login</button></form>';
 const script=`const assert=require('node:assert/strict'),http=require('node:http');const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_CREDENTIAL_KEY='k'.repeat(40);CONFIG.BACKLINK_ARTIFACTS_DIR=${JSON.stringify(path.join(dir,'artifacts'))};
 const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js'),{BacklinkCredentials:C}=require('./dist/services/backlinks/credentials.js'),{BacklinkBrowser:B,savedState}=require('./dist/services/backlinks/browser.js'),{ChromiumVerification:V}=require('./dist/services/backlinks/chromium-verification.js'),{BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';
 const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');if(req.url==='/otp')res.end(${JSON.stringify(otp)});else res.end((req.method==='POST'?'<div class=err>User not found</div>':'')+${JSON.stringify(login)});});
 (async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;const site=await R.create({name:'Fixture',url:base,login_url:base+'/otp',login_config:{success_url_pattern:'/otp'}},'test');await C.setForSite(site.id,{secret:{username:'owner@example.com',password:'private-fixture-pass'}},'test');
 let result=await B.testLogin(site.id,'test');assert.equal(result.outcome,'needs_human');assert.equal(result.identification.kind,'login_otp');assert.equal(result.challenge,'two_factor');assert.equal(await savedState(site.id),undefined);
 const session=await V.open(site.id,'test');assert.equal(session.identification.kind,'login_otp');await assert.rejects(()=>V.complete(session.session_id,'test'),e=>e.status===409);await V.close(session.session_id);assert.equal(await savedState(site.id),undefined);
 await R.update(site.id,{login_url:base+'/login',login_config:{failure_selector:'.err'}},'test');result=await B.testLogin(site.id,'test');assert.equal(result.outcome,'failed');assert.match(result.detail,/User not found/);assert.equal((await R.get(site.id)).challenge_status,'none');assert(!JSON.stringify(result).includes('private-fixture-pass'));assert.equal(await savedState(site.id),undefined);
 server.close();process.exit(0);})().catch(e=>{console.error(e.stack);server.close();process.exit(1)});`;
 const r=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:60000});assert.equal(r.status,0,r.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
