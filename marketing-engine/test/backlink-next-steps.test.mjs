import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('next steps: after the emailed code, the icon, stored screenshots and a fitted description are sent on step 2',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'next-steps-'));
 try{
 const script=`
 const assert=require('node:assert/strict');const http=require('node:http');const fs=require('node:fs');const path=require('node:path');
 const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_CREDENTIAL_KEY='k'.repeat(40);CONFIG.BACKLINK_MODE='live';
 CONFIG.BACKLINK_ARTIFACTS_DIR=${JSON.stringify(path.join(dir,'artifacts'))};
 const shots=path.join(CONFIG.BACKLINK_ARTIFACTS_DIR,'brand-screenshots');fs.mkdirSync(shots,{recursive:true});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==','base64');
 for(const n of ['01-home.png','02-list.png','03-detail.png','04-how.png'])fs.writeFileSync(path.join(shots,n),png);
 const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
 const M=require('./dist/services/backlinks/mailbox.js');const P=require('./dist/services/backlinks/publishers.js');
 const {BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';
 // fitText keeps whole sentences when it can.
 assert.equal(P.fitText('One two three. Four five six seven.',20),'One two three.');
 assert.equal(P.fitText('short',200),'short');
 assert.equal(P.productScreenshots().length,4);
 let report=null;
 const step2='<div class="assets"><input type="file" id="icon" accept="image/png"><input type="file" id="shots" multiple accept="image/png"><textarea id="desc" maxlength="40"></textarea><button id="gen" type="button">Generate</button></div>'
  +'<script>document.getElementById("gen").onclick=function(){var q="icon="+document.getElementById("icon").files.length+"&shots="+document.getElementById("shots").files.length+"&desc="+encodeURIComponent(document.getElementById("desc").value);fetch("/report?"+q).then(function(){document.querySelector(".assets").remove();var p=document.createElement("p");p.id="made";p.textContent="Page generated";document.body.appendChild(p);});};</script>';
 const server=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{res.setHeader('Content-Type','text/html');
  if(req.url.startsWith('/form'))return res.end('<form method="post" action="/code"><input id="name" name="name"><button id="go" type="submit">Send</button></form>');
  if(req.url.startsWith('/code'))return res.end('<form method="post" action="/step2"><input id="code" name="code"><button id="verify" type="submit">Verify</button></form>');
  if(req.url.startsWith('/step2'))return res.end(step2);
  if(req.url.startsWith('/report')){report=Object.fromEntries(new URL(req.url,'http://x').searchParams);return res.end('ok');}
  res.end('<p>home</p>');});});
 (async()=>{
 await new Promise(r=>server.listen(0,r));const base='http://127.0.0.1:'+server.address().port;
 M.BacklinkMailbox.findVerification=async()=>({found:true,url:'',code:'551204',subject:'s',from:'f',received:null});
 const site=await R.create({name:'Steps',url:base+'/form'},'test');
 await R.update(site.id,{publish_config:{url:base+'/form',no_login:true,fields:{'#name':'title'},submit_selector:'#go',
  inline_code:{code_selector:'#code',submit_selector:'#verify'},
  next_steps:[{wait_selector:'.assets',logo_selector:'#icon',screenshots_selector:'#shots',screenshots_min:3,screenshots_max:10,fields:{'#desc':'description'},submit_selector:'#gen'}]}},'test');
 const row=await db.queryOne('SELECT * FROM backlink_sites WHERE id=?',[site.id]);row.automation_policy='browser_permitted';
 const content={id:1,title:'TenderHub',description:'Tenders in Sri Lanka. Tracked daily for businesses across the island.',target_url:'https://tenderhub.lk/',keywords:''};
 const r=await P.publisherFor(row).publish({site:row,content,secret:null,mode:'live'});
 assert.equal(r.status,'SUBMITTED_PENDING_REVIEW',r.detail);
 assert.deepEqual(report,{icon:'1',shots:'4',desc:'Tenders in Sri Lanka.'});
 // Too few stored screenshots: the step stops before submitting, and the listing is not counted.
 for(const n of ['02-list.png','03-detail.png'])fs.unlinkSync(path.join(shots,n));report=null;
 await assert.rejects(P.publisherFor(row).publish({site:row,content,secret:null,mode:'live'}),/at least 3 product screenshots/);
 assert.equal(report,null);
 server.close();process.exit(0);
 })().catch(e=>{console.error(e.stack);server.close();process.exit(1)});`;
 const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:240000});assert.equal(result.status,0,result.stdout+result.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
