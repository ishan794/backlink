import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
test('emailed codes: main-domain sender accepted, code entered after a listing submit, password set from an emailed link',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'email-codes-'));
 try{
 const script=`
 const assert=require('node:assert/strict');const http=require('node:http');
 const {CONFIG}=require('./dist/config/env.js');CONFIG.DB_PATH=${JSON.stringify(path.join(dir,'engine.db'))};CONFIG.BACKLINK_CREDENTIAL_KEY='k'.repeat(40);CONFIG.BACKLINK_MODE='live';
 const db=require('./dist/db/database.js');const {BacklinkRegistry:R}=require('./dist/services/backlinks/registry.js');
 const {BacklinkCredentials:Cr}=require('./dist/services/backlinks/credentials.js');
 const M=require('./dist/services/backlinks/mailbox.js');const P=require('./dist/services/backlinks/publishers.js');
 const {BacklinkNetwork:N}=require('./dist/services/backlinks/network.js');N.assertHealthy=async()=> '127.0.0.1';
 // Sender on the site's main domain is accepted; an unrelated sender is not.
 assert.equal(M.extractVerificationCode('Verify your email','Your Launch Llama verification code is 482913','hello@launchllama.co',['tools.launchllama.co']),'482913');
 assert.equal(M.extractVerificationCode('Verify your email','Your Launch Llama verification code is 482913','hello@other.co',['tools.launchllama.co']),null);
 assert.equal(M.extractVerificationCode('Your Launch Llama verification code','YOUR VERIFICATION CODE Enter this code to verify your email and finish creating your Launch Llama account. 604218 This code expires in 10 minutes. Featured gets ~10x more impressions and a newsletter spot to 12,000 founders.','hello@launchllama.co',['tools.launchllama.co']),'604218');
 assert.equal(M.extractVerificationCode('Your code','Enter this code to verify your email and finish creating your Launch Llama account right now please. 111111 and 222222','hello@launchllama.co',['tools.launchllama.co']),null);
 // Mergeek: Chinese-only email, the code comes before 验证码; HTML colours are not codes.
 assert.equal(M.extractVerificationCode('Mergeek.com - 获取邮箱验证码','<style>p{color:#333333}</style><p style="color:#666666">欢迎来到 Mergeek.com！</p><h1>482913</h1><p>请在页面输入以上验证码，10 分钟内有效。</p>','hi@mail5.mergeek.com',['mergeek.com']),'482913');
 assert.equal(M.extractVerificationCode('您的验证码','验证码：305117，请勿泄露','hi@mail5.mergeek.com',['mergeek.com']),'305117');
 assert.equal(M.extractVerificationCode('Mergeek 周报','本周热榜 123456 和 654321','hi@mail5.mergeek.com',['mergeek.com']),null);
 assert.equal(M.extractVerificationCode('Welcome','Enter this code to verify your email and finish creating your Launch Llama account right now please and thanks. Brand colour #123456. 777001','hello@launchllama.co',['tools.launchllama.co']),'777001');
 assert.equal(M.registrableDomain('x.brandmix.com.lk'),'brandmix.com.lk');assert.equal(M.registrableDomain('a.b.co'),'');
 assert.deepEqual(M.extractSiteLinks('<a href="https://brandmix.lk/my-account/lost-password/?action=newaccount&amp;key=K1&amp;login=t">Set password</a> https://evil.com/x',['brandmix.lk']).map(l=>l.url),['https://brandmix.lk/my-account/lost-password/?action=newaccount&key=K1&login=t']);
 let posted='';let codeSeen='';let sent=false;
 const server=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{res.setHeader('Content-Type','text/html');
  if(req.url.startsWith('/form'))return res.end('<form method="post" action="/sent"><input id="name" name="name"><button id="go" type="submit">Send</button></form>');
  if(req.url.startsWith('/sent'))return res.end('<form method="post" action="/done"><input id="code" name="code" autocomplete="one-time-code"><button id="send" type="button" onclick="fetch(&quot;/sendcode&quot;)">Send code</button><button id="verify" type="submit">Verify</button></form>');
  if(req.url.startsWith('/sendcode')){sent=true;return res.end('ok');}
  if(req.url.startsWith('/done')){codeSeen=new URLSearchParams(b).get('code');return res.end('<p id="ok">Thanks, submitted</p>');}
  if(req.url.startsWith('/setpw'))return res.end('<form method="post" action="/pwdone"><input id="pw" name="pw" type="password"><input id="pw2" name="pw2" type="password"><button id="save" type="submit">Save</button></form>');
  if(req.url.startsWith('/pwdone')){posted=b;return res.end('<p>Your password has been saved.</p>');}
  res.end('<p>home</p>');});});
 (async()=>{console.log('start');
 await new Promise(r=>server.listen(0,r));const port=server.address().port;const base='http://127.0.0.1:'+port;
 M.BacklinkMailbox.findVerification=async(siteId,since,signIn,allowCode,pattern)=>pattern?{found:true,url:'http://127.0.0.2:'+port+'/setpw?key=abc',code:null,subject:'s',from:'f',received:null}:(sent?{found:true,url:'',code:'731554',subject:'s',from:'f',received:null}:{found:false});
 // Code box after a listing submit: the emailed code is entered and confirmed.
 const site=await R.create({name:'Codes',url:base+'/form'},'test');
 await R.update(site.id,{publish_config:{url:base+'/form',no_login:true,fields:{'#name':'title'},submit_selector:'#go',success_selector:'#ok',inline_code:{code_selector:'#code',submit_selector:'#verify',send_selector:'#send'}}},'test');
 const row=await db.queryOne('SELECT * FROM backlink_sites WHERE id=?',[site.id]);row.automation_policy='browser_permitted';
 const content={id:1,title:'TenderHub',description:'Tenders in Sri Lanka, tracked daily for businesses.',target_url:'https://tenderhub.lk/',keywords:''};
 const orig=global.setTimeout;
 console.log('step publish');const r=await P.publisherFor(row).publish({site:row,content,secret:null,mode:'live'});
 assert.equal(r.status,'SUBMITTED_PENDING_REVIEW');assert.equal(codeSeen,'731554');assert.equal(sent,true);
 assert.equal(JSON.stringify(r).includes('731554'),false);
 // Password link: the vault password is set on the emailed page; the result never contains it.
 const s2=await R.create({name:'Pw',url:'http://127.0.0.2:'+port+'/'},'test');
 await Cr.setForSite(s2.id,{secret:{username:'team@example.lk',password:'Vault-Pass-123'}},'test');
 await R.update(s2.id,{account_status:'pending_verification',register_config:{password_link:{link_pattern:'setpw\\?key=',password_selector:'#pw',confirm_selector:'#pw2',submit_selector:'#save'}}},'test');
 console.log('step pw');const v=await M.BacklinkMailbox.completeVerification(s2.id,'test');
 assert.equal(v.status,'verified',v.detail);assert.match(posted,/pw=Vault-Pass-123&pw2=Vault-Pass-123/);
 assert.equal(JSON.stringify(v).includes('Vault-Pass-123'),false);
 const rec=await db.queryAll('SELECT detail FROM backlink_verifications WHERE site_id=?',[s2.id]);assert.equal(JSON.stringify(rec).includes('Vault-Pass-123'),false);
 assert.equal((await R.get(s2.id)).account_status,'registered');
 server.close();process.exit(0);
 })().catch(e=>{console.error(e.stack);server.close();process.exit(1)});`;
 const result=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:240000});assert.equal(result.status,0,result.stdout+result.stderr);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
