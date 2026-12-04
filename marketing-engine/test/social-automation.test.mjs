import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('Instagram activity restriction is not retried automatically', () => isolated(`
  const {InstagramApi}=require('./dist/services/social/instagram-api.js');
  route('post','/media',async()=>{throw httpError(400,{error:{message:'We restrict certain activity to protect our community.',code:4,error_subcode:2207051}});});
  await assert.rejects(InstagramApi.publishPhoto('test-user','test-token','https://tenderhub.lk/example.jpg','Test caption'),error=>
    error.retryable===false && /2207051/.test(error.message));
`));

// Each scenario runs in a fresh process with its own database. Platform and
// TenderHub HTTP calls are answered by stubs at the axios boundary, so every
// assertion is about what the engine records from a given platform answer.
function isolated(script) {
  const result = spawnSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict'), fs=require('fs'), os=require('os'), path=require('path');
    // Daily-slot scenarios need enough time before Colombo midnight. Keep the
    // wall clock deterministic; explicit-date rollover tests remain unchanged.
    const WallDate=Date, clockOffset=WallDate.UTC(2026,9,27,4,0,0)-WallDate.now();
    global.Date=class extends WallDate {
      constructor(...args){super(...(args.length?args:[WallDate.now()+clockOffset]));}
      static now(){return WallDate.now()+clockOffset;}
    };
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'tenderhub-social-test-'));
    const {CONFIG}=require('./dist/config/env.js');
    Object.assign(CONFIG,{DB_PATH:path.join(temp,'test.db'),POSTERS_DIR:path.join(temp,'posters'),RAW_IMAGES_DIR:path.join(temp,'raw'),AI_PROVIDER:'fallback',
      SOCIAL_TOKEN_KEY:require('crypto').randomBytes(32).toString('hex'),
      MARKETING_API_KEY:require('crypto').randomBytes(24).toString('hex'),TENDERHUB_API_URL:'http://tenderhub.test/api/v1',TENDERHUB_BASE_URL:'https://tenderhub.lk',
      SOCIAL_MEDIA_PUBLIC_BASE:'https://tenderhub.lk/social-media',FACEBOOK_PAGE_ID:'',FACEBOOK_PAGE_ACCESS_TOKEN:'',FACEBOOK_PAGE_NAME:'TenderHub.lk',FACEBOOK_APP_ID:'',FACEBOOK_APP_SECRET:'',
      INSTAGRAM_ACCOUNT_ID:'',INSTAGRAM_PAGE_ACCESS_TOKEN:'',TIKTOK_CLIENT_KEY:'',TIKTOK_CLIENT_SECRET:''});
    const {execute,queryOne,queryAll}=require('./dist/db/database.js');
    const {SocialAutomation,sqlTime,dailyDistributionSlots}=require('./dist/services/social/automation.js');
    const {SocialAccounts,validRedirectUri}=require('./dist/services/social/accounts.js');
    const {seal,open}=require('./dist/services/secret-box.js');
    const {SocialController}=require('./dist/controllers/social-controller.js');
    const {PostsController}=require('./dist/controllers/posts-controller.js');
    const axios=require('axios'); const calls=[];
    const routes={get:[],post:[]};
    const route=(method,match,handler)=>routes[method].unshift({match,handler});
    for (const method of ['get','post']) axios[method]=async(url,...rest)=>{
      calls.push({method,url,args:rest});
      const hit=routes[method].find(r=>typeof r.match==='string'?url.includes(r.match):r.match.test(url));
      if(!hit) throw Object.assign(new Error('unexpected '+method+' '+url),{code:'ENOTFOUND'});
      return hit.handler(url,...rest);
    };
    const httpError=(status,data)=>Object.assign(new Error('HTTP '+status),{response:{status,data}});
    const future='2099-01-01 00:00:00';
    const notice=(id,extra={})=>({id,kind:'tender',title:'Supply of laboratory equipment',reference:'REF-'+id,slug:'notice-'+id,buyer:'Test Authority',category:'Medical',district:'Colombo',closing_at:future,has_notice_image:true,...extra});
    async function seedTender(id){
      const sharp=require('sharp');const image=path.join(temp,'notice-'+id+'.png');
      await sharp({create:{width:400,height:800,channels:3,background:'#ffffff'}}).png().toFile(image);
      await execute("INSERT INTO tenders (source_id,reference,slug,title,tender_url,closing_at,local_image_path) VALUES (?,?,?,?,?,?,?)",[String(id),'REF-'+id,'notice-'+id,'Supply of laboratory equipment','https://tenderhub.lk/tenders/notice-'+id,future,image]);
      route('get','/notices/'+id,async()=>({data:{data:notice(id)}}));
    }
    function connectFacebookEnv(){CONFIG.FACEBOOK_PAGE_ID='1001';CONFIG.FACEBOOK_PAGE_ACCESS_TOKEN='page-token';}
    async function connectTikTok(){
      await execute("INSERT INTO social_accounts (platform,account_id,account_name,username,status,token_cipher,refresh_cipher,token_expires_at,refresh_expires_at,scopes,settings_json) VALUES ('tiktok','open-1','TenderHub','tenderhub.lk','connected',?,?,?,?,?,?)",
        [seal('tt-access'),seal('tt-refresh'),new Date(Date.now()+86400000).toISOString(),new Date(Date.now()+86400000*300).toISOString(),'user.info.basic,video.publish',JSON.stringify({privacy_level:'PUBLIC_TO_EVERYONE',privacy_level_options:['PUBLIC_TO_EVERYONE','SELF_ONLY']})]);
    }
    const tiktokOk=(data)=>({data:{data,error:{code:'ok',message:''}}});
    const target=(source,platform)=>queryOne('SELECT * FROM social_post_targets WHERE source_id=? AND platform=?',[String(source),platform]);
    const response=()=>({code:200,status(n){this.code=n;return this},json(body){this.body=body;return this},end(){return this},sendFile(p){this.file=p;return this}});
    (async()=>{${script}})().then(()=>{fs.rmSync(temp,{recursive:true,force:true});process.exit(0)}).catch(e=>{console.error(e);fs.rmSync(temp,{recursive:true,force:true});process.exit(1)});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('enable automation: Facebook Publish Now and TikTok scheduled run independently through the worker', () => isolated(`
  await seedTender(123); connectFacebookEnv(); await connectTikTok();
  route('post','/1001/photos',async()=>({data:{id:'photo-9',post_id:'1001_555'}}));
  route('get','/1001_555',async()=>({data:{permalink_url:'https://www.facebook.com/tenderhub/posts/555'}}));
  const at=new Date(Date.now()+3*3600*1000).toISOString().replace('Z','+00:00');
  await SocialAutomation.decide('123',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'},tiktok:{enabled:true,mode:'schedule',scheduled_at:at}}},'7');
  await SocialAutomation.runDue();
  const fb=await target(123,'facebook');
  assert.equal(fb.status,'published');assert.equal(fb.external_post_id,'1001_555');assert.equal(fb.post_url,'https://www.facebook.com/tenderhub/posts/555');
  assert.ok(fb.published_at);assert.equal(fb.updated_by,'staff#7');
  const tt=await target(123,'tiktok');
  assert.equal(tt.status,'scheduled');assert.equal(tt.scheduled_at,sqlTime(new Date(at)));
  assert.equal(calls.filter(c=>c.url.includes('open.tiktokapis.com')).length,0,'TikTok must wait for its own schedule');
  const pub=await queryOne("SELECT * FROM social_publications WHERE target_id=? AND status='SUCCESS'",[fb.id]);
  assert.equal(pub.channel,'facebook_page');assert.equal(pub.fb_post_id,'1001_555');
  // The real Facebook message is the branded caption, never a competitor brand.
  const sent=calls.find(c=>c.url.includes('/photos'));
  assert.ok(sent,'photo upload was sent');
  assert.equal((await queryOne('SELECT status FROM marketing_posts')).status,'PUBLISHED');

  // TikTok becomes due: submitted, awaiting TikTok, then confirmed with the public post id.
  await execute('UPDATE social_post_targets SET scheduled_at=? WHERE id=?',[sqlTime(new Date(Date.now()-1000)),tt.id]);
  let initBody;
  route('post','creator_info',async()=>tiktokOk({creator_username:'tenderhub.lk',privacy_level_options:['PUBLIC_TO_EVERYONE','SELF_ONLY']}));
  route('post','content/init',async(url,body)=>{initBody=body;return tiktokOk({publish_id:'v_pub_1'});});
  route('post','status/fetch',async()=>tiktokOk({status:'PROCESSING_DOWNLOAD'}));
  let report=await SocialAutomation.runDue();
  assert.equal(report.awaitingConfirmation,1);
  let row=await target(123,'tiktok');assert.equal(row.status,'publishing');assert.equal(row.remote_publish_id,'v_pub_1');
  assert.equal(initBody.media_type,'PHOTO');assert.equal(initBody.post_mode,'DIRECT_POST');assert.equal(initBody.post_info.privacy_level,'PUBLIC_TO_EVERYONE');
  const file=initBody.source_info.photo_images[0];
  assert.match(file,/^https:\\/\\/tenderhub\\.lk\\/social-media\\/poster_\\d+_\\d+\\.jpg$/);
  // The artwork is public only while TikTok needs it.
  let res=response();await SocialController.media({params:{file:path.basename(file)}},res);assert.ok(res.file,'poster served for a publishing TikTok post');
  res=response();await SocialController.media({params:{file:'poster_1_1.jpg'}},res);assert.equal(res.code,404);
  // Raw TikTok JSON through the client's own parser: int64 ids must survive.
  route('post','status/fetch',async(url,body,opts)=>({data:opts.transformResponse[0]('{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[7300000000000000001]},"error":{"code":"ok","message":""}}')}));
  report=await SocialAutomation.runDue();
  row=await target(123,'tiktok');
  assert.equal(row.status,'published');assert.equal(row.post_url,'https://www.tiktok.com/@tenderhub.lk/photo/7300000000000000001');
  const summary=await SocialAutomation.summary();
  assert.equal(summary.tabs.published,2);assert.equal(summary.lastWorkerRun.published,1);
`));

test('nothing is posted unless an administrator enabled it; Skip and Disable keep it that way', () => isolated(`
  await seedTender(1); await seedTender(2); connectFacebookEnv();
  await execute("INSERT INTO marketing_posts (tender_id,status) VALUES (1,'PENDING_APPROVAL')");
  let report=await SocialAutomation.runDue();
  assert.equal(report.claimed,0);
  await SocialAutomation.decide('2',{action:'skip'},'7');
  for (const p of ['facebook','tiktok']) assert.equal((await target(2,p)).status,'skipped');
  await SocialAutomation.decide('1',{action:'enable',platforms:{facebook:{enabled:true,mode:'hold'},tiktok:{enabled:false}}},'7');
  assert.equal((await target(1,'facebook')).status,'pending');assert.equal((await target(1,'tiktok')).status,'disabled');
  report=await SocialAutomation.runDue();
  assert.equal(report.claimed,0);
  assert.equal(calls.filter(c=>c.method==='post').length,0,'no platform call was made');
  await assert.rejects(SocialAutomation.decide('1',{action:'enable',platforms:{}},'7'),/at least one platform/);
`));

test('schedule input is strict and checked against server time and the tender deadline', () => isolated(`
  await seedTender(5); connectFacebookEnv();
  route('get','/notices/5',async()=>({data:{data:notice(5,{closing_at:sqlTime(new Date(Date.now()+86400000))})}}));
  const enable=(scheduled_at)=>SocialAutomation.decide('5',{action:'enable',platforms:{facebook:{enabled:true,mode:'schedule',scheduled_at}}},'7');
  for (const bad of ['next tuesday','2099-01-01 10:00','2099-01-01T10:00:00',new Date(Date.now()-60000).toISOString(),new Date(Date.now()+90*86400000).toISOString()]) {
    await assert.rejects(enable(bad),(e)=>e.status===422,bad);
  }
  await assert.rejects(enable(new Date(Date.now()+2*86400000).toISOString()),/after the tender closes/);
  await enable(new Date(Date.now()+3600000).toISOString());
  const fb=await target(5,'facebook');assert.equal(fb.status,'scheduled');
  // Cancel, then reschedule: each change is a real, audited transition.
  await SocialAutomation.act(fb.id,'cancel',{},'7');assert.equal((await target(5,'facebook')).status,'cancelled');
  await execute('UPDATE social_post_targets SET scheduled_at=? WHERE id=?',[sqlTime(new Date(Date.now()-1000)),fb.id]);
  assert.equal((await SocialAutomation.runDue()).claimed,0,'a cancelled post never runs');
  await SocialAutomation.act(fb.id,'schedule',{scheduled_at:new Date(Date.now()+7200000).toISOString()},'7');
  assert.equal((await target(5,'facebook')).status,'scheduled');
  assert.ok((await queryAll("SELECT * FROM audit_logs WHERE entity_type='social_target'")).length>=3);
`));

test('daily Facebook posters are scheduled now and then every 20 minutes', () => isolated(`
  const hourSlots=dailyDistributionSlots(24,new Date('2026-10-08T18:30:00Z'));
  const thirtySlots=dailyDistributionSlots(30,new Date('2026-10-08T18:30:00Z'));
  assert.equal(hourSlots[0].toISOString(),'2026-10-08T18:30:00.000Z');
  assert.equal(hourSlots[1]-hourSlots[0],20*60*1000);
  assert.equal(thirtySlots[1]-thirtySlots[0],20*60*1000);
  assert.equal(thirtySlots.at(-1)-thirtySlots[0],29*20*60*1000);

  await seedTender(601);await seedTender(602);await seedTender(603);connectFacebookEnv();
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  const result=await SocialAutomation.bulkEnableFacebook(['601','602','603'],today,'7');
  assert.equal(result.poster_count,3);assert.equal(result.scheduled,3);assert.equal(result.interval_seconds,1200);assert.equal(result.interval_minutes,20);
  const rows=await queryAll("SELECT status,scheduled_at FROM social_post_targets WHERE platform='facebook' ORDER BY scheduled_at");
  assert.equal(rows.length,3);assert.ok(rows.every(row=>row.status==='scheduled'));
  assert.ok(Math.abs(Date.parse(rows[1].scheduled_at.replace(' ','T')+'Z')-Date.parse(rows[0].scheduled_at.replace(' ','T')+'Z')-result.interval_seconds*1000)<=1000);
  assert.equal(calls.filter(call=>call.url.includes('/photos')).length,0,'scheduling never publishes during preparation');
`));

test('daily Instagram and multi-platform posters share exactly the same 20-minute slots', () => isolated(`
  await seedTender(701);await seedTender(702);connectFacebookEnv();
  Object.assign(CONFIG,{INSTAGRAM_APP_ID:'ig-app',INSTAGRAM_APP_SECRET:'ig-secret'});
  route('post','api.instagram.com/oauth/access_token',async()=>({data:{access_token:'short-ig',user_id:1784}}));
  route('get','graph.instagram.com/access_token',async()=>({data:{access_token:'long-ig',expires_in:5184000}}));
  route('get','/me',async()=>({data:{user_id:'1784',username:'tenderhub.lk',name:'TenderHub',account_type:'BUSINESS'}}));
  await SocialAccounts.connect('instagram','code','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','7','direct');

  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  const igResult=await SocialAutomation.bulkEnableInstagram(['701','702'],today,'7');
  assert.equal(igResult.platform,'instagram');
  assert.equal(igResult.poster_count,2);
  assert.equal(igResult.scheduled,2);
  assert.equal(igResult.interval_minutes,20);
  const igRows=await queryAll("SELECT status,scheduled_at FROM social_post_targets WHERE platform='instagram' ORDER BY scheduled_at");
  assert.equal(igRows.length,2);
  assert.ok(igRows.every(row=>row.status==='scheduled'));

  const allResult=await SocialAutomation.bulkEnableAll(['facebook','instagram'],['701','702'],today,'7');
  assert.equal(allResult.scheduled,4); // 2 on facebook + 2 on instagram
  for(const id of [701,702]) assert.equal((await target(id,'facebook')).scheduled_at,(await target(id,'instagram')).scheduled_at);
`));

test('overlapping daily ticks share discovery and a later tick can run again', () => isolated(`
  let release, discoveries=0;
  const gate=new Promise(resolve=>{release=resolve;});
  route('get','/internal/social/today-tenders',async()=>{
    discoveries++;
    await gate;
    return {data:{data:[],meta:{pages:1}}};
  });
  const first=SocialAutomation.dailyAutoPublishFacebook();
  const second=SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(first,second);
  release();
  await Promise.all([first,second]);
  assert.equal(discoveries,1);
  await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(discoveries,2);
`));

test('daily discovery paginates the real collection, preserves slots and decisions, and includes late arrivals', () => isolated(`
  for(const id of [801,802,803,804,805]) await seedTender(id);
  connectFacebookEnv();
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  let late=false;
  route('get','/internal/social/today-tenders',async(url,opts)=>{
    assert.equal(opts.headers['x-marketing-key'],CONFIG.MARKETING_API_KEY);
    return {data:{data:opts.params.page===1 ? [{id:801,promotable:true},{id:802,promotable:true},{id:805,promotable:false,blocker:'No notice image'}] : [{id:803,promotable:true},...(late?[{id:804,promotable:true}]:[])],meta:{pages:2}}};
  });
  await SocialAutomation.decide('803',{action:'skip'},'7');
  // Cache import date is irrelevant: the API collection date is authoritative.
  await execute("UPDATE tenders SET ingested_at='2020-01-01 00:00:00'");
  const first=await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(first.scheduled,4);assert.equal(first.blocked.length,1);
  const original=(await target(802,'facebook')).scheduled_at;
  const latestOriginal=(await queryOne("SELECT MAX(scheduled_at) AS at FROM social_post_targets WHERE collection_day=?",[today])).at;
  late=true;
  const again=await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(again.scheduled,6);
  assert.equal((await target(802,'facebook')).scheduled_at,original,'reconciliation must not push a slot back');
  assert.equal((await target(804,'facebook')).scheduled_at,(await target(804,'instagram')).scheduled_at);
  assert.equal(Date.parse((await target(804,'facebook')).scheduled_at.replace(' ','T')+'Z'),Date.parse(latestOriginal.replace(' ','T')+'Z')+20*60*1000);
  assert.equal((await target(803,'facebook')).status,'skipped');
  assert.equal(await target(805,'facebook'),null);
  assert.equal((await SocialAutomation.summary()).lastDailyRun.discovered,5);
`));

test('daily discovery migrates untouched legacy schedules to the 20-minute cadence without changing published or staff-managed targets', () => isolated(`
  for(const id of [901,902,903,904]) await seedTender(id);
  connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  route('get','/internal/social/today-tenders',async()=>({data:{data:[901,902,903,904].map(id=>({id,promotable:true})),meta:{pages:1}}}));
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await SocialAutomation.dailyAutoPublishFacebook();
  await execute("UPDATE social_post_targets SET scheduled_at=datetime('now','+55 minutes') WHERE source_id='901'");
  await execute("UPDATE social_post_targets SET scheduled_at=datetime('now','+110 minutes') WHERE source_id='902'");
  await execute("UPDATE social_post_targets SET scheduled_at=datetime('now','+165 minutes') WHERE source_id='903'");
  await execute("UPDATE social_post_targets SET scheduled_at=datetime('now','+220 minutes'),updated_by='staff#7' WHERE source_id='904'");
  await execute("UPDATE social_post_targets SET status='published',published_at=CURRENT_TIMESTAMP,attempt_count=1 WHERE source_id='901'");

  await SocialAutomation.dailyAutoPublishFacebook();
  const rows=await queryAll("SELECT source_id,platform,scheduled_at,status,updated_by FROM social_post_targets WHERE collection_day=? ORDER BY scheduled_at,source_id,platform",[today]);
  const system=[...new Set(rows.filter(r=>r.status==='scheduled'&&r.updated_by==='SYSTEM_DAILY_SOCIAL').map(r=>r.scheduled_at))];
  assert.equal(system.length,2);
  assert.equal(Date.parse(system[1].replace(' ','T')+'Z')-Date.parse(system[0].replace(' ','T')+'Z'),20*60*1000);
  assert.ok(rows.filter(r=>r.source_id==='901').every(r=>r.status==='published'));
  assert.ok(rows.filter(r=>r.source_id==='904').every(r=>r.updated_by==='staff#7'));
  assert.equal((await queryAll("SELECT * FROM audit_logs WHERE action='DAILY_CADENCE_RESCHEDULED'")).length,4);
`));

test('both connections are preflighted before any schedule is changed', () => isolated(`
  await seedTender(811);connectFacebookEnv();
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await assert.rejects(SocialAutomation.bulkEnableAll(['facebook','instagram'],['811'],today,'7'),/Instagram is not connected/);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM social_post_targets')).n,0);
`));

test('legacy Instagram restriction state self-heals into a connected cooldown without blocking scheduling', () => isolated(`
  await seedTender(812); connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher,last_error) VALUES ('instagram','1784','error',?,?)",
    [seal('ig-token'),'Instagram: We restrict certain activity to protect our community. (code 4/2207051)']);
  route('get','/internal/social/today-tenders',async()=>({data:{data:[{id:812,promotable:true}],meta:{pages:1}}}));
  const report=await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(report.scheduled,2);
  assert.equal(report.platformErrors.instagram,undefined);
  assert.equal((await target(812,'facebook')).status,'scheduled');
  assert.equal((await target(812,'instagram')).status,'scheduled');
  const account=(await SocialAccounts.status()).instagram;
  assert.equal(account.connected,true);assert.equal(account.status,'connected');assert.equal(account.temporarily_paused,true);
  assert.equal(account.provider_pause_until,null);
  assert.equal(account.provider_pause_requires_manual_resume,true);
`));

test('Instagram activity restriction preserves OAuth and queue until staff resume', () => isolated(`
  await seedTender(813);
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  await SocialAutomation.decide('813',{action:'enable',platforms:{instagram:{enabled:true,mode:'schedule',scheduled_at:new Date(Date.now()+3600000).toISOString()}}},'7');
  await execute("UPDATE social_post_targets SET scheduled_at=? WHERE source_id='813' AND platform='instagram'",[sqlTime(new Date(Date.now()-1000))]);
  route('post','/1784/media',async()=>{throw httpError(400,{error:{message:'We restrict certain activity to protect our community.',code:4,error_subcode:2207051}});});
  let report=await SocialAutomation.runDue();
  let instagram=await target(813,'instagram');
  assert.equal(report.failed,0);assert.equal(report.retrying,0);
  assert.equal(instagram.status,'scheduled');assert.equal(instagram.attempt_count,0);assert.equal(instagram.next_attempt_at,null);
  let account=(await SocialAccounts.status()).instagram;
  assert.equal(account.connected,true);assert.equal(account.temporarily_paused,true);
  assert.equal((await SocialAutomation.runDue()).claimed,0);
  assert.equal(calls.filter(c=>c.url.includes('/1784/media')).length,1,'pause prevents repeated Meta calls');

  await execute("UPDATE settings SET value=? WHERE key='social_provider_pause_instagram'",[JSON.stringify({until:new Date(Date.now()-1000).toISOString(),reason:'We restrict certain activity to protect our community. (code 4/2207051)'})]);
  assert.equal((await SocialAccounts.providerPause('instagram')).requires_manual_resume,true,'legacy cooldown upgrades to persistent pause');
  assert.equal((await SocialAutomation.runDue()).claimed,0,'elapsed legacy cooldown cannot re-publish');
  await execute("DELETE FROM settings WHERE key='social_provider_pause_instagram'");
  assert.equal((await SocialAccounts.providerPause('instagram')).requires_manual_resume,true,'pending restricted post restores a missing pause');
  await SocialAccounts.resumeInstagramPublishing('staff#7');
  assert.equal(await SocialAccounts.providerPause('instagram'),null,'staff resume clears both the pause and its queued restriction markers');
  route('post','/1784/media',async()=>({data:{id:'container-813'}}));
  route('get','/container-813',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>({data:{id:'ig-813'}}));
  route('get','/ig-813',async()=>({data:{permalink:'https://www.instagram.com/p/ig-813/'}}));
  report=await SocialAutomation.runDue();
  instagram=await target(813,'instagram');account=(await SocialAccounts.status()).instagram;
  assert.equal(report.published,1);assert.equal(instagram.status,'published');assert.equal(account.temporarily_paused,false);assert.equal(account.last_error,null);
  assert.equal(calls.filter(c=>c.url.endsWith('/1784/media')).length,2);
`));

test('one Instagram restriction stops the rest of the batch without blocking Facebook', () => isolated(`
  await seedTender(814); await seedTender(815); connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  const at=new Date(Date.now()+3600000).toISOString();
  for (const id of [814,815]) {
    await SocialAutomation.decide(String(id),{action:'enable',platforms:{instagram:{enabled:true,mode:'schedule',scheduled_at:at},facebook:{enabled:true,mode:'schedule',scheduled_at:at}}},'7');
  }
  await execute("UPDATE social_post_targets SET scheduled_at=?",[sqlTime(new Date(Date.now()-1000))]);
  route('post','/1784/media',async()=>{throw httpError(400,{error:{message:'We restrict certain activity to protect our community.',code:4,error_subcode:2207051}});});
  route('post','/1001/photos',async(url)=>({data:{id:'photo-1',post_id:'1001_'+url.length}}));
  route('get','/1001_',async()=>({data:{permalink_url:'https://www.facebook.com/tenderhub'}}));
  await SocialAutomation.runDue();
  assert.equal(calls.filter(c=>c.url.endsWith('/1784/media')).length,1);
  assert.equal((await target(815,'instagram')).status,'scheduled');
  assert.equal((await target(814,'facebook')).status,'published');
  assert.equal((await target(815,'facebook')).status,'published');
  assert.equal((await SocialAutomation.summary()).overdue,0,'paused Instagram queue is not a worker outage');
  await SocialAutomation.runDue();
  assert.equal(calls.filter(c=>c.url.endsWith('/1784/media')).length,1);
`));

test('a batch boundary never separates a Facebook/Instagram pair and both requests start together', () => isolated(`
  await seedTender(821);connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await SocialAutomation.bulkEnableAll(['facebook','instagram'],['821'],today,'7');
  await execute("UPDATE social_post_targets SET scheduled_at=?",[sqlTime(new Date(Date.now()-1000))]);
  let instagramStarted=false;
  route('post','/photos',async()=>{
    for(let i=0;i<100&&!instagramStarted;i++) await new Promise(r=>setTimeout(r,10));
    assert.ok(instagramStarted,'Instagram must start before Facebook finishes');
    return {data:{id:'photo',post_id:'fb-821'}};
  });
  route('post','/1784/media',async()=>{instagramStarted=true;return {data:{id:'container'}}});
  route('get','/container',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>({data:{id:'ig-821'}}));
  const report=await SocialAutomation.runDue({limit:1});
  assert.equal(report.published,2);assert.equal(report.claimed,2);
  assert.equal((await target(821,'facebook')).external_post_id,'fb-821');
  assert.equal((await target(821,'instagram')).external_post_id,'ig-821');
  assert.equal((await SocialAutomation.runDue()).claimed,0);
`));

test('automatic preparation failures are recorded and can recover without reopening failed publications', () => isolated(`
  await seedTender(831);connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  route('get','/internal/social/today-tenders',async()=>({data:{data:[{id:831,promotable:true}],meta:{pages:1}}}));
  route('get','/notices/831',async()=>{throw httpError(503,{})});
  assert.equal((await SocialAutomation.dailyAutoPublishFacebook()).failed,2);
  assert.match((await target(831,'facebook')).last_error,/503/);
  route('get','/notices/831',async()=>({data:{data:notice(831)}}));
  assert.equal((await SocialAutomation.dailyAutoPublishFacebook()).scheduled,2);
  await execute("UPDATE social_post_targets SET status='failed',last_error='ambiguous result',attempt_count=1 WHERE platform='instagram'");
  await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal((await target(831,'instagram')).status,'failed');
`));

test('daily posts never retry into a later day and early closing tenders receive an earlier shared slot', () => isolated(`
  await seedTender(841);await seedTender(842);connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  const closing=sqlTime(new Date(Date.now()+10*60000));
  route('get','/notices/842',async()=>({data:{data:notice(842,{closing_at:closing})}}));
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await SocialAutomation.bulkEnableAll(['facebook','instagram'],['841','842'],today,'7');
  assert.ok((await target(842,'facebook')).scheduled_at<closing);
  assert.equal((await target(842,'facebook')).scheduled_at,(await target(842,'instagram')).scheduled_at);
  await execute("UPDATE social_post_targets SET collection_day='2020-01-01',scheduled_at='2020-01-01 00:00:00' WHERE source_id='842'");
  const report=await SocialAutomation.runDue();
  assert.equal(report.failed,2);
  assert.match((await target(842,'facebook')).last_error,/publishing window ended/);
  assert.equal(calls.filter(c=>c.method==='post').length,0);
`));

test('connection errors do not accumulate reconnect prefixes', () => isolated(`
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','error',?)",[seal('ig-token')]);
  await SocialAccounts.recordError('instagram','Instagram connection needs to be reconnected: Instagram connection needs to be reconnected: token rejected',true);
  for(let i=0;i<3;i++) {
    try { await SocialAccounts.instagramCredentials(); } catch(e) { await SocialAccounts.recordError('instagram',e.message,true); }
  }
  assert.equal((await SocialAccounts.row('instagram')).last_error,'token rejected');
`));

test('today auth rejections resume after reconnection but operator disable remains disabled', () => isolated(`
  await seedTender(851);await seedTender(852);connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  route('get','/internal/social/today-tenders',async()=>({data:{data:[{id:851,promotable:true},{id:852,promotable:true}],meta:{pages:1}}}));
  await SocialAutomation.dailyAutoPublishFacebook();
  // A prior provider auth rejection explicitly marked safe for reconnect retry.
  const row=await target(851,'instagram');
  const {PlatformError}=require('./dist/services/social/platform-error.js');
  await SocialAutomation.markFailure({...row,attempt_count:1},'scheduled',new PlatformError('token revoked',false,true),{failed:0,retrying:0,results:[]});
  assert.equal((await target(851,'instagram')).retry_after_reconnect,1);
  await SocialAutomation.act((await target(852,'instagram')).id,'disable',{},'7');
  const restricted=await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal(restricted.scheduled,2);
  assert.match(restricted.platformErrors.instagram,/reconnected/);
  await execute("UPDATE social_accounts SET status='connected',last_error=NULL WHERE platform='instagram'");
  await SocialAutomation.dailyAutoPublishFacebook();
  assert.equal((await target(851,'instagram')).status,'scheduled');
  assert.equal((await target(851,'instagram')).retry_after_reconnect,0);
  assert.equal((await target(852,'instagram')).status,'disabled');
`));

test('tenders that are not public, closed, or have no connected account are refused', () => isolated(`
  route('get','/notices/9',async()=>{throw httpError(404,{reason:'not_found'});});
  await assert.rejects(SocialAutomation.decide('9',{action:'enable',platforms:{facebook:{enabled:true,mode:'hold'}}},'7'),(e)=>e.status===409&&/not publicly published/.test(e.message));
  await seedTender(10);
  await assert.rejects(SocialAutomation.decide('10',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'}}},'7'),(e)=>e.status===409&&/not connected/i.test(e.message));
  route('get','/notices/10',async()=>({data:{data:notice(10,{closing_at:'2020-01-01 00:00:00'})}}));
  await assert.rejects(SocialAutomation.decide('10',{action:'enable',platforms:{facebook:{enabled:true,mode:'hold'}}},'7'),/closed/);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM social_post_targets WHERE automation_enabled=1')).n,0);
  // Withdrawn between scheduling and publishing: recorded as a real failure, nothing sent.
  await seedTender(11); connectFacebookEnv();
  await SocialAutomation.decide('11',{action:'enable',platforms:{facebook:{enabled:true,mode:'schedule',scheduled_at:new Date(Date.now()+3600000).toISOString()}}},'7');
  await execute("UPDATE social_post_targets SET scheduled_at=? WHERE source_id='11'",[sqlTime(new Date(Date.now()-1000))]);
  route('get','/notices/11',async()=>{throw httpError(404,{});});
  await SocialAutomation.runDue();
  const t=await target(11,'facebook');assert.equal(t.status,'failed');assert.match(t.last_error,/no longer publicly published/);
  assert.equal(calls.filter(c=>c.url.includes('/photos')).length,0);
`));

test('platform failures are safely reported; transient errors retry with backoff; ambiguous timeouts never auto-repost', () => isolated(`
  await seedTender(20); connectFacebookEnv();
  route('post','/photos',async()=>{throw httpError(400,{error:{message:'Invalid OAuth access token.',code:190}});});
  await SocialAutomation.decide('20',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  let t=await target(20,'facebook');
  assert.equal(t.status,'failed');assert.equal(t.last_error,'Facebook access expired or was revoked. Reconnect Facebook.');
  assert.equal((await queryOne("SELECT error_message FROM social_publications WHERE target_id=?",[t.id])).error_message,t.last_error);

  // Retry after the cause is fixed.
  route('post','/photos',async()=>({data:{id:'p2',post_id:'1001_2'}}));
  route('get','/1001_2',async()=>({data:{}}));
  await SocialAutomation.act(t.id,'retry',{},'7');await SocialAutomation.runDue();
  t=await target(20,'facebook');assert.equal(t.status,'published');assert.equal(t.post_url,'https://www.facebook.com/1001_2');
  await assert.rejects(SocialAutomation.act(t.id,'publish-now',{},'7'),(e)=>e.status===409,'never published twice');

  await seedTender(21);
  let attempts=0;
  route('post','/photos',async()=>{attempts++;throw httpError(500,{error:{message:'An unexpected error has occurred.',code:2}});});
  await SocialAutomation.decide('21',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  t=await target(21,'facebook');
  assert.equal(t.status,'approved');assert.equal(t.attempt_count,1);assert.match(t.last_error,/automatic retry 1\\/2/);assert.ok(t.next_attempt_at>sqlTime());
  for (let i=0;i<2;i++){await execute('UPDATE social_post_targets SET next_attempt_at=? WHERE id=?',[sqlTime(new Date(Date.now()-1000)),t.id]);await SocialAutomation.runDue();}
  t=await target(21,'facebook');assert.equal(t.status,'failed');assert.equal(attempts,3);

  await seedTender(22);
  attempts=0;
  route('post','/photos',async()=>{attempts++;throw Object.assign(new Error('timeout of 60000ms exceeded'),{code:'ECONNABORTED'});});
  await SocialAutomation.decide('22',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  t=await target(22,'facebook');
  assert.equal(t.status,'failed');assert.equal(attempts,1);assert.match(t.last_error,/may or may not have been published/);
`));

test('an expired OAuth Page token fails over to the CI-managed continuity credential', () => isolated(`
  await seedTender(23);
  Object.assign(CONFIG,{FACEBOOK_PAGE_ID:'1001',FACEBOOK_PAGE_ACCESS_TOKEN:'stable-page-token'});
  await execute("INSERT INTO social_accounts (platform,account_id,account_name,status,token_cipher,settings_json) VALUES ('facebook','1001','TenderHub.lk','connected',?,?)",
    [seal('expired-oauth-page-token'),JSON.stringify({publishing_enabled:true})]);
  let attempts=0;
  route('post','/photos',async()=>{
    attempts++;
    if(attempts===1) throw httpError(400,{error:{message:'Invalid OAuth access token.',code:190}});
    return {data:{id:'p23',post_id:'1001_23'}};
  });
  route('get','/1001_23',async()=>({data:{permalink_url:'https://www.facebook.com/tenderhub/posts/23'}}));
  await SocialAutomation.decide('23',{action:'enable',platforms:{facebook:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  let t=await target(23,'facebook');
  assert.equal(t.status,'approved');assert.equal(t.retry_after_reconnect,0);assert.match(t.last_error,/credential failover/);
  const account=await SocialAccounts.status();
  assert.equal(account.facebook.connected,true);assert.equal(account.facebook.fallback_active,true);assert.equal(account.facebook.oauth_status,'error');
  assert.equal((await SocialAccounts.facebookCredentials()).pageToken,'stable-page-token');
  await execute('UPDATE social_post_targets SET next_attempt_at=? WHERE id=?',[sqlTime(new Date(Date.now()-1000)),t.id]);
  await SocialAutomation.runDue();
  t=await target(23,'facebook');assert.equal(t.status,'published');assert.equal(attempts,2);
`));

test('Instagram remains effective through the sealed server credential when OAuth is invalid', () => isolated(`
  Object.assign(CONFIG,{INSTAGRAM_ACCOUNT_ID:'17849990001',INSTAGRAM_PAGE_ACCESS_TOKEN:'stable-instagram-page-token'});
  await execute("INSERT INTO social_accounts (platform,account_id,username,status,token_cipher,last_error,settings_json) VALUES ('instagram','17849990001','tenderhub.lk','error',?,?,?)",
    [seal('expired-instagram-oauth-token'),'Instagram access expired.',JSON.stringify({auth_mode:'facebook_login',account_type:'BUSINESS',publishing_enabled:true})]);
  let account=await SocialAccounts.status();
  assert.equal(account.instagram.connected,true);assert.equal(account.instagram.fallback_active,true);assert.equal(account.instagram.oauth_status,'error');
  assert.deepEqual(await SocialAccounts.instagramCredentials(),{userId:'17849990001',token:'stable-instagram-page-token',username:'tenderhub.lk',authMode:'facebook_login',source:'environment'});
  route('get','/17849990001',async()=>({data:{id:'17849990001',username:'tenderhub.lk',name:'TenderHub'}}));
  assert.equal((await SocialAccounts.verify('instagram')).ok,true);
  assert.equal((await SocialAccounts.row('instagram')).status,'error','environment verification must not revive the expired OAuth token');
  account=await SocialAccounts.status();assert.equal(account.instagram.connected,true);assert.equal(account.instagram.fallback_active,true);
`));

test('unreadable social tokens cannot appear connected or publishable', () => isolated(`
  await execute("INSERT INTO social_accounts (platform,status,token_cipher,settings_json) VALUES ('facebook','connected',?,?)",
    [seal('old-facebook-token'),JSON.stringify({publishing_enabled:true})]);
  await execute("INSERT INTO social_accounts (platform,status,token_cipher,settings_json) VALUES ('instagram','connected',?,?)",
    [seal('old-instagram-token'),JSON.stringify({account_type:'BUSINESS',publishing_enabled:true})]);
  CONFIG.SOCIAL_TOKEN_KEY=require('crypto').randomBytes(32).toString('hex');
  const status=await SocialAccounts.status();
  for (const platform of ['facebook','instagram']) {
    assert.equal(status[platform].connected,false);
    assert.equal(status[platform].status,'error');
    assert.equal(status[platform].capabilities.can_publish,false);
    assert.match(status[platform].last_error,/decrypt/);
    await assert.rejects(SocialAccounts.setSettings(platform,{publishing_enabled:true},'7'),/decrypt/);
  }
`));

test('TikTok rejections and interrupted publishes are reported honestly', () => isolated(`
  await seedTender(30); await connectTikTok();
  route('post','creator_info',async()=>tiktokOk({creator_username:'tenderhub.lk',privacy_level_options:['SELF_ONLY']}));
  await SocialAutomation.decide('30',{action:'enable',platforms:{tiktok:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  let t=await target(30,'tiktok');assert.equal(t.status,'failed');assert.match(t.last_error,/no longer offers privacy level PUBLIC_TO_EVERYONE/);
  route('post','creator_info',async()=>tiktokOk({creator_username:'tenderhub.lk',privacy_level_options:['PUBLIC_TO_EVERYONE']}));
  route('post','content/init',async()=>tiktokOk({publish_id:'v_2'}));
  route('post','status/fetch',async()=>tiktokOk({status:'FAILED',fail_reason:'picture_size_check_failed'}));
  await SocialAutomation.act(t.id,'retry',{},'7');await SocialAutomation.runDue();
  t=await target(30,'tiktok');assert.equal(t.status,'failed');assert.equal(t.last_error,'TikTok rejected the post: picture_size_check_failed.');

  // A claim left behind by a stopped process is closed with an unknown outcome, never re-sent.
  await execute("UPDATE social_post_targets SET status='publishing', remote_publish_id=NULL, claimed_at=? WHERE id=?",[sqlTime(new Date(Date.now()-11*60000)),t.id]);
  const before=calls.length;await SocialAutomation.runDue();
  t=await target(30,'tiktok');assert.equal(t.status,'failed');assert.match(t.last_error,/interrupted/);
  assert.equal(calls.slice(before).filter(c=>c.url.includes('content/init')).length,0);
`));

test('tokens are sealed at rest and OAuth connections store only what the platform returned', () => isolated(`
  const originalKey = CONFIG.SOCIAL_TOKEN_KEY;
  const sealed=seal('secret-page-token');assert.ok(!sealed.includes('secret'));assert.equal(open(sealed),'secret-page-token');
  CONFIG.SOCIAL_TOKEN_KEY='another-key-another-key-another-key';assert.throws(()=>open(sealed),/Reconnect/);CONFIG.SOCIAL_TOKEN_KEY=originalKey;
  assert.equal(validRedirectUri('facebook','https://tenderhub.lk/api/admin/social-oauth/facebook/callback'),'https://tenderhub.lk/api/admin/social-oauth/facebook/callback');
  for (const bad of ['https://evil.example/api/admin/social-oauth/facebook/callback','https://tenderhub.lk/api/admin/social-oauth/tiktok/callback','https://tenderhub.lk/api/admin/social-oauth/facebook/callback?x=1',42]) assert.equal(validRedirectUri('facebook',bad),null);

  await assert.rejects(SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7'),/not configured/);
  Object.assign(CONFIG,{FACEBOOK_APP_ID:'app',FACEBOOK_APP_SECRET:'shh'});
  const login=new URL(SocialAccounts.authorizeUrl('facebook','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','state-123456789012345'));
  assert.equal(login.hostname,'www.facebook.com');
  assert.equal(login.searchParams.get('redirect_uri'),'https://tenderhub.lk/api/admin/social-oauth/facebook/callback');
  assert.equal(login.searchParams.get('state'),'state-123456789012345');
  assert.equal(login.searchParams.get('auth_type'),'rerequest');
  assert.deepEqual(login.searchParams.get('scope').split(','),['pages_show_list','pages_read_engagement','pages_manage_posts','business_management']);
  route('get','/oauth/access_token',async(url,opts)=>({data:{access_token:opts.params.grant_type?'long-user':'short-user',expires_in:5184000}}));
  route('get','graph.facebook.com/v21.0/me',async()=>({data:{id:'user-1',name:'Tender Hub Owner'}}));
  let pageLookups=0;
  route('get','/me/accounts',async()=>{pageLookups++;return {data:{data:[]}};});
  route('get','/debug_token',async()=>({data:{data:{app_id:'app',is_valid:true,type:'PAGE',user_id:'user-1'}}}));
  await assert.rejects(SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7'),/Tender Hub Owner.*PAGE token.*personal USER token/);
  assert.equal(pageLookups,0,'a non-user token must be rejected before Page discovery');
  route('get','/debug_token',async(url,opts)=>({data:{data:opts.params.input_token==='page-111'
    ? {app_id:'app',is_valid:true,type:'PAGE',profile_id:'111',scopes:['pages_read_engagement','pages_manage_posts']}
    : {app_id:'app',is_valid:true,type:'USER',user_id:'user-1'}}}));
  route('get','/me/permissions',async()=>({data:{data:[{permission:'pages_show_list',status:'declined'}]}}));
  await assert.rejects(SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7'),/permissions missing: pages_show_list/);
  assert.equal(pageLookups,0,'missing permissions must be reported before an empty Page list');
  route('get','/me/permissions',async()=>({data:{data:['pages_show_list','pages_read_engagement','pages_manage_posts','business_management'].map(permission=>({permission,status:'granted'}))}}));
  route('get','/me/businesses',async()=>({data:{data:[]}}));
  await assert.rejects(SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7'),/neither .*accounts nor the configured Business Portfolio/);
  assert.equal((await queryAll("SELECT * FROM social_accounts WHERE platform = 'facebook'")).length,0,'failed connection must not store tokens');
  let diagnostic=await SocialAccounts.facebookDiagnostic();
  assert.equal(diagnostic.authenticated_user_name,'Tender Hub Owner');assert.equal(diagnostic.authenticated_user_id,'user-1');
  assert.equal(diagnostic.token_type,'USER');assert.equal(diagnostic.token_valid,true);assert.equal(diagnostic.pages_returned,0);assert.equal(diagnostic.expected_page_found,false);
  assert.ok(!JSON.stringify(diagnostic).includes('long-user'),'diagnostics must not expose tokens');
  route('get','/me/accounts',async()=>({data:{data:[{id:'111',name:'TenderHub.lk',tasks:['CREATE_CONTENT']}]}}));
  await assert.rejects(SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7'),/1 Page record.*lacked a Page ID or Page access token/);
  route('get','/me/accounts',async(url,opts)=>({data:opts.params.after
    ? {data:[{id:'222',name:'Other Page',access_token:'page-222',tasks:['ANALYZE']}]}
    : {data:[{id:'111',name:'TenderHub.lk',access_token:'page-111',tasks:['CREATE_CONTENT']}],paging:{next:'next-page',cursors:{after:'cursor2'}}}}));
  route('get','/111',async()=>({data:{id:'111',name:'TenderHub.lk'}}));
  let status=await SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7');
  diagnostic=await SocialAccounts.facebookDiagnostic();assert.equal(diagnostic.pages_returned,2);assert.equal(diagnostic.expected_page_found,true);
  assert.equal(status.status,'needs_page');assert.deepEqual(status.pages.map(p=>p.id),['111','222']);assert.equal(status.pages[0].can_publish,true);assert.equal(status.pages[1].can_publish,false);
  assert.equal(status.account_id,null,'OAuth must not auto-select a Page');
  await assert.rejects(SocialAccounts.facebookCredentials(),/no Page is selected/);
  await assert.rejects(SocialAccounts.selectFacebookPage('222','7'),/Only the configured TenderHub Page/);
  await assert.rejects(SocialAccounts.selectFacebookPage('333','7'),/not managed/);
  status=await SocialAccounts.selectFacebookPage('111','7');
  assert.equal(status.connected,true);assert.equal(status.account_name,'TenderHub.lk');
  assert.deepEqual(await SocialAccounts.facebookCredentials(),{pageId:'111',pageToken:'page-111',source:'oauth'});
  assert.equal((await SocialAccounts.verify('facebook')).ok,true);
  const raw=JSON.stringify(await queryAll('SELECT * FROM social_accounts'));
  for (const secret of ['page-111','page-222','long-user']) assert.ok(!raw.includes(secret),secret+' stored in plaintext');
  assert.ok(!JSON.stringify(await SocialAccounts.status()).includes('page-111'));
  // Health checks rely on the non-expiring Page token, not the 60-day USER
  // token. An unusable USER token must not disconnect a publishable Page.
  route('get','/me/permissions',async()=>{throw httpError(400,{error:{code:190,message:'expired user token'}})});
  const expiredUser=await SocialAccounts.verify('facebook');
  assert.equal(expiredUser.ok,true);assert.equal(expiredUser.account.status,'connected');

  // A real loss of Page publishing scopes still fails closed.
  route('get','/debug_token',async(url,opts)=>({data:{data:opts.params.input_token==='page-111'
    ? {app_id:'app',is_valid:true,type:'PAGE',profile_id:'111',scopes:['pages_read_engagement']}
    : {app_id:'app',is_valid:true,type:'USER',user_id:'user-1'}}}));
  route('get','/me/accounts',async()=>({data:{data:[{id:'111',name:'TenderHub.lk',access_token:'page-111',tasks:['ANALYZE']}]}}));
  const removedPermission=await SocialAccounts.verify('facebook');
  assert.equal(removedPermission.ok,false);assert.match(removedPermission.error,/publishing permissions/);
  assert.equal(removedPermission.account.status,'error');
  route('get','/me/accounts',async()=>({data:{data:[{id:'111',name:'TenderHub.lk',access_token:'page-111',tasks:['CREATE_CONTENT']}]}}));
  route('get','/me/permissions',async()=>({data:{data:['pages_show_list','pages_read_engagement','pages_manage_posts','business_management'].map(permission=>({permission,status:'granted'}))}}));
  status=await SocialAccounts.connect('facebook','new-code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7');
  assert.equal(status.status,'needs_page','reconnect requires fresh Page selection');
  status=await SocialAccounts.selectFacebookPage('111','7');
  assert.equal(status.connected,true);
  route('get','/debug_token',async(url,opts)=>({data:{data:opts.params.input_token==='page-111'
    ? {app_id:'app',is_valid:true,type:'PAGE',profile_id:'111',scopes:['pages_read_engagement','pages_manage_posts']}
    : {app_id:'app',is_valid:false,type:'USER',user_id:'user-1'}}}));
  const revokedUser=await SocialAccounts.verify('facebook');
  assert.equal(revokedUser.ok,true);assert.equal(revokedUser.account.status,'connected');
  await assert.rejects(SocialAccounts.disconnect('facebook','7'),/protected TenderHub production connection/);
  assert.equal((await SocialAccounts.status()).facebook.connected,true);

  Object.assign(CONFIG,{TIKTOK_CLIENT_KEY:'ck',TIKTOK_CLIENT_SECRET:'cs'});
  route('post','/v2/oauth/token/',async()=>({data:{access_token:'act.1',refresh_token:'rft.1',open_id:'open-9',scope:'user.info.basic,video.publish',expires_in:86400,refresh_expires_in:31536000}}));
  route('post','creator_info',async()=>tiktokOk({creator_username:'tenderhub.lk',creator_nickname:'TenderHub',privacy_level_options:['PUBLIC_TO_EVERYONE','SELF_ONLY']}));
  status=await SocialAccounts.connect('tiktok','code','https://tenderhub.lk/api/admin/social-oauth/tiktok/callback','7');
  assert.equal(status.connected,true);assert.equal(status.username,'tenderhub.lk');assert.equal(status.privacy_level,'PUBLIC_TO_EVERYONE');
  await assert.rejects(SocialAccounts.setTikTokPrivacy('FRIENDS','7'),/must be one of/);
  // Expiring token is refreshed before use.
  await execute("UPDATE social_accounts SET token_expires_at=? WHERE platform='tiktok'",[new Date(Date.now()+60000).toISOString()]);
  route('post','/v2/oauth/token/',async(url,body)=>{assert.match(body,/grant_type=refresh_token/);return {data:{access_token:'act.2',refresh_token:'rft.2',open_id:'open-9',scope:'user.info.basic,video.publish',expires_in:86400,refresh_expires_in:31536000}};});
  assert.equal((await SocialAccounts.tiktokToken()).accessToken,'act.2');
  route('post','/v2/oauth/revoke/',async()=>({data:{}}));
  await SocialAccounts.disconnect('tiktok','7');
  assert.equal((await SocialAccounts.status()).tiktok.connected,false);
`));

test('Facebook discovers the configured Page through its Business Portfolio when me/accounts is empty', () => isolated(`
  Object.assign(CONFIG,{FACEBOOK_APP_ID:'app',FACEBOOK_APP_SECRET:'shh',FACEBOOK_PAGE_ID:'1397638323426258',FACEBOOK_PAGE_NAME:'Tenderhub.lk',FACEBOOK_BUSINESS_ID:'412714297899560'});
  route('get','/oauth/access_token',async(url,opts)=>({data:{access_token:opts.params.grant_type?'business-user-token':'short-user',expires_in:5184000}}));
  route('get','/debug_token',async(url,opts)=>({data:{data:opts.params.input_token==='fresh-page-token'
    ? {app_id:'app',is_valid:true,type:'PAGE',profile_id:'1397638323426258',scopes:['pages_read_engagement','pages_manage_posts']}
    : {app_id:'app',is_valid:true,type:'USER',user_id:'employee-1'}}}));
  route('get','graph.facebook.com/v21.0/me',async()=>({data:{id:'employee-1',name:'Tender Hub'}}));
  route('get','/me/permissions',async()=>({data:{data:['pages_show_list','pages_read_engagement','pages_manage_posts','business_management'].map(permission=>({permission,status:'granted'}))}}));
  route('get','/me/accounts',async()=>({data:{data:[]}}));
  route('get','/me/businesses',async()=>({data:{data:[{id:'412714297899560',name:'Flxware Technologies Pvt Ltd'}]}}));
  route('get','/412714297899560/owned_pages',async()=>({data:{data:[{id:'1397638323426258',name:'Tenderhub.lk',tasks:['CREATE_CONTENT']}]}}));
  route('get','/1397638323426258',async()=>({data:{id:'1397638323426258',name:'Tenderhub.lk',access_token:'fresh-page-token',tasks:['CREATE_CONTENT']}}));

  let status=await SocialAccounts.connect('facebook','code','https://tenderhub.lk/api/admin/social-oauth/facebook/callback','7');
  assert.equal(status.status,'connected');assert.equal(status.account_id,'1397638323426258');assert.deepEqual(status.pages.map(p=>p.id),['1397638323426258']);assert.equal(status.pages[0].can_publish,true);
  const diagnostic=await SocialAccounts.facebookDiagnostic();
  assert.equal(diagnostic.discovery_method,'business_portfolio');assert.equal(diagnostic.business_matched,true);assert.equal(diagnostic.expected_page_found,true);
  assert.equal(status.connected,true);assert.equal(status.account_name,'Tenderhub.lk');assert.equal((await SocialAccounts.verify('facebook')).ok,true);
  const raw=JSON.stringify(await queryAll('SELECT * FROM social_accounts'));
  for(const secret of ['business-user-token','fresh-page-token']) assert.ok(!raw.includes(secret),secret+' stored in plaintext');
`));

test('the legacy Approve & Publish button goes through the same queue and worker', () => isolated(`
  await seedTender(40); connectFacebookEnv();
  route('post','/photos',async()=>({data:{id:'p40',post_id:'1001_40'}}));
  route('get','/1001_40',async()=>({data:{permalink_url:'https://www.facebook.com/x/posts/40'}}));
  const {QueueService}=require('./dist/services/queue-service.js');
  const {postId}=await QueueService.createDraftForTender(1);
  const res=response();
  await PostsController.approveAndPublish({params:{id:String(postId)},header:()=> '7'},res);
  assert.equal(res.body.success,true);assert.equal(res.body.publishedUrl,'https://www.facebook.com/x/posts/40');
  assert.equal((await target(40,'facebook')).status,'published');
  // Deleting a draft with live automation is refused.
  const del=response();await PostsController.deleteDraft({params:{id:String(postId)},header:()=> '7'},del);assert.equal(del.code,409);
`));

test('Instagram: container, processing check, publish; the stored result is what Instagram returned', () => isolated(`
  await seedTender(50);
  await execute("INSERT INTO social_accounts (platform,account_id,account_name,username,status,token_cipher,token_expires_at) VALUES ('instagram','1784','TenderHub','tenderhub.lk','connected',?,?)",
    [seal('ig-token'),new Date(Date.now()+30*86400000).toISOString()]);
  let created, published;
  // Stubs match by substring, newest first: register the broader path first.
  route('post','/1784/media',async(url,body,opts)=>{created=opts.params;return {data:{id:'cont-1'}};});
  route('post','/1784/media_publish',async(url,body,opts)=>{published=opts.params;return {data:{id:'1790001'}};});
  route('get','/cont-1',async()=>({data:{status_code:'FINISHED'}}));
  route('get','/1790001',async()=>({data:{permalink:'https://www.instagram.com/p/ABC123/'}}));
  await SocialAutomation.decide('50',{action:'enable',platforms:{instagram:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  const t=await target(50,'instagram');
  assert.equal(t.status,'published');assert.equal(t.external_post_id,'1790001');assert.equal(t.post_url,'https://www.instagram.com/p/ABC123/');
  assert.match(created.image_url,/^https:\\/\\/tenderhub\\.lk\\/social-media\\/poster_\\d+_\\d+\\.jpg$/);
  assert.equal(created.access_token,'ig-token');assert.equal(published.creation_id,'cont-1');
  // The preview shows exactly the caption Instagram received.
  const preview=await SocialAutomation.preview('50',false);
  assert.equal(preview.available,true);assert.equal(preview.platforms.instagram.text,created.caption);
  assert.ok(created.caption.length<=2200);
  assert.equal(preview.accounts.instagram.username,'tenderhub.lk');
  // Other platforms were never enabled for this tender.
  assert.equal((await target(50,'facebook')).status,'disabled');assert.equal((await target(50,'tiktok')).status,'disabled');
`));

test('Instagram: a failed image is reported verbatim and an ambiguous publish is never re-sent', () => isolated(`
  await seedTender(51); await seedTender(52);
  await execute("INSERT INTO social_accounts (platform,account_id,username,status,token_cipher,token_expires_at) VALUES ('instagram','1784','tenderhub.lk','connected',?,?)",
    [seal('ig-token'),new Date(Date.now()+30*86400000).toISOString()]);
  route('post','/1784/media',async()=>({data:{id:'cont-x'}}));
  route('get','/cont-x',async()=>({data:{status_code:'ERROR',status:'Error: Media download has failed.'}}));
  await SocialAutomation.decide('51',{action:'enable',platforms:{instagram:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  let t=await target(51,'instagram');assert.equal(t.status,'failed');assert.match(t.last_error,/could not process the image \\(ERROR: Error: Media download has failed\\.\\)/);

  let publishes=0;
  route('get','/cont-x',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>{publishes++;throw Object.assign(new Error('socket hang up'),{code:'ECONNRESET'});});
  await SocialAutomation.decide('52',{action:'enable',platforms:{instagram:{enabled:true,mode:'now'}}},'7');
  await SocialAutomation.runDue();
  t=await target(52,'instagram');assert.equal(t.status,'failed');assert.equal(publishes,1);assert.match(t.last_error,/may or may not have been published/);
`));

test('Instagram login stores only a sealed token; the password never reaches TenderHub', () => isolated(`
  await assert.rejects(SocialAccounts.connect('instagram','code','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','7'),/not configured/);
  Object.assign(CONFIG,{FACEBOOK_APP_ID:'facebook-app',FACEBOOK_APP_SECRET:'facebook-secret',INSTAGRAM_APP_ID:'ig-app',INSTAGRAM_APP_SECRET:'ig-secret'});
  const facebookUrl=new URL(SocialAccounts.authorizeUrl('instagram','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','state-123456789012345'));
  assert.equal(facebookUrl.host,'www.facebook.com');
  const url=new URL(SocialAccounts.authorizeUrl('instagram','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','state-123456789012345','direct'));
  assert.equal(url.host,'www.instagram.com');assert.equal(url.searchParams.get('scope'),'instagram_business_basic,instagram_business_content_publish');
  assert.equal(validRedirectUri('instagram','https://tenderhub.lk/api/admin/social-oauth/instagram/callback'),'https://tenderhub.lk/api/admin/social-oauth/instagram/callback');
  route('post','api.instagram.com/oauth/access_token',async()=>({data:{access_token:'short-ig',user_id:1784}}));
  route('get','graph.instagram.com/access_token',async(url,opts)=>{assert.equal(opts.params.grant_type,'ig_exchange_token');return {data:{access_token:'long-ig',expires_in:5184000}};});
  route('get','/me',async()=>({data:{user_id:'1784',username:'tenderhub.lk',name:'TenderHub',account_type:'BUSINESS'}}));
  const status=await SocialAccounts.connect('instagram','code','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','7','direct');
  assert.equal(status.connected,true);assert.equal(status.username,'tenderhub.lk');
  const raw=JSON.stringify(await queryAll('SELECT * FROM social_accounts'));
  for (const secret of ['short-ig','long-ig']) assert.ok(!raw.includes(secret),secret+' stored in plaintext');
  assert.deepEqual(await SocialAccounts.instagramCredentials(),{userId:'1784',token:'long-ig',username:'tenderhub.lk',authMode:'instagram_login',source:'oauth'});
  // Renewed automatically within 7 days of expiry.
  await execute("UPDATE social_accounts SET token_expires_at=? WHERE platform='instagram'",[new Date(Date.now()+2*86400000).toISOString()]);
  route('get','refresh_access_token',async()=>({data:{access_token:'renewed-ig',expires_in:5184000}}));
  assert.equal((await SocialAccounts.instagramCredentials()).token,'renewed-ig');
`));

test('Instagram discovers and selects the linked professional account through Facebook Login', () => isolated(`
  Object.assign(CONFIG,{FACEBOOK_APP_ID:'app',FACEBOOK_APP_SECRET:'secret',FACEBOOK_PAGE_ID:'1397638323426258',FACEBOOK_PAGE_NAME:'Tenderhub.lk',INSTAGRAM_APP_ID:'',INSTAGRAM_APP_SECRET:''});
  const login=new URL(SocialAccounts.authorizeUrl('instagram','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','state-123456789012345'));
  assert.equal(login.hostname,'www.facebook.com');
  assert.deepEqual(login.searchParams.get('scope').split(','),['pages_show_list','pages_read_engagement','instagram_basic','instagram_content_publish','business_management']);
  route('get','/oauth/access_token',async(url,opts)=>({data:{access_token:opts.params.grant_type?'ig-fb-user':'short-user',expires_in:5184000}}));
  route('get','/debug_token',async()=>({data:{data:{app_id:'app',is_valid:true,type:'USER',user_id:'employee-1'}}}));
  route('get','graph.facebook.com/v21.0/me',async()=>({data:{id:'employee-1',name:'Tender Hub'}}));
  route('get','/me/permissions',async()=>({data:{data:['pages_show_list','pages_read_engagement','instagram_basic','instagram_content_publish','business_management'].map(permission=>({permission,status:'granted'}))}}));
  route('get','/me/accounts',async()=>({data:{data:[{id:'1397638323426258',name:'Tenderhub.lk',access_token:'instagram-page-token',tasks:['CREATE_CONTENT']}]}}));
  route('get','/1397638323426258',async(url,opts)=>{
    if (opts.params.fields.includes('instagram_business_account')) {
      assert.ok(!opts.params.fields.includes('account_type'), 'Must not request account_type from Facebook Page node');
      assert.equal(opts.params.fields, 'id,name,instagram_business_account{id,username}');
      return {data:{id:'1397638323426258',name:'Tenderhub.lk',instagram_business_account:{id:'17849990001',username:'tenderhub.lk'}}};
    }
    return {data:{id:'1397638323426258',name:'Tenderhub.lk'}};
  });
  route('get','/17849990001',async(url,opts)=>{
    assert.ok(!opts.params.fields.includes('account_type'), 'Must not request account_type from IG User node on Graph API');
    assert.ok(!opts.params.fields.includes('user_id'), 'Must not request user_id from IG User node on Graph API');
    assert.equal(opts.params.fields, 'id,username,name');
    return {data:{id:'17849990001',username:'tenderhub.lk',name:'TenderHub'}};
  });
  let status=await SocialAccounts.connect('instagram','code','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','7');
  assert.equal(status.status,'needs_account');assert.equal(status.connected,false);assert.equal(status.instagram_accounts.length,1);assert.equal(status.instagram_accounts[0].username,'tenderhub.lk');
  assert.ok(!JSON.stringify(status).includes('ig-fb-user'));assert.ok(!JSON.stringify(status).includes('instagram-page-token'));
  status=await SocialAccounts.selectInstagramAccount('17849990001','7');
  assert.equal(status.connected,true);assert.equal(status.username,'tenderhub.lk');assert.equal(status.capabilities.can_publish,true);
  assert.deepEqual(await SocialAccounts.instagramCredentials(),{userId:'17849990001',token:'instagram-page-token',username:'tenderhub.lk',authMode:'facebook_login',source:'oauth'});
  assert.equal((await SocialAccounts.verify('instagram')).ok,true);
  const raw=JSON.stringify(await queryAll("SELECT * FROM social_accounts WHERE platform='instagram'"));
  for(const secret of ['ig-fb-user','instagram-page-token']) assert.ok(!raw.includes(secret),secret+' stored in plaintext');
  const diagnostic=await SocialAccounts.instagramDiagnostic();
  assert.equal(diagnostic.outcome,'verified');
  assert.equal(diagnostic.verification_status,'verified');
  assert.equal(diagnostic.publishing_eligible,true);
  assert.equal(diagnostic.graph_endpoint,'GET /17849990001?fields=id,username,name');
  assert.ok(!JSON.stringify(diagnostic).includes('ig-fb-user'));
`));

test('Instagram handles Meta error 100 gracefully and records safe redacted diagnostic', () => isolated(`
  Object.assign(CONFIG,{FACEBOOK_APP_ID:'app',FACEBOOK_APP_SECRET:'secret',FACEBOOK_PAGE_ID:'1397638323426258',FACEBOOK_PAGE_NAME:'Tenderhub.lk',INSTAGRAM_APP_ID:'',INSTAGRAM_APP_SECRET:''});
  route('get','/oauth/access_token',async(url,opts)=>({data:{access_token:'ig-fb-user',expires_in:5184000}}));
  route('get','/debug_token',async()=>({data:{data:{app_id:'app',is_valid:true,type:'USER',user_id:'employee-1'}}}));
  route('get','graph.facebook.com/v21.0/me',async()=>({data:{id:'employee-1',name:'Tender Hub'}}));
  route('get','/me/permissions',async()=>({data:{data:['pages_show_list','pages_read_engagement','instagram_basic','instagram_content_publish','business_management'].map(permission=>({permission,status:'granted'}))}}));
  route('get','/me/accounts',async()=>({data:{data:[{id:'1397638323426258',name:'Tenderhub.lk',access_token:'instagram-page-token',tasks:['CREATE_CONTENT']}]}}));
  route('get','/1397638323426258',async()=>{
    const err = new Error('Request failed with status code 400');
    err.response = {
      status: 400,
      data: {
        error: {
          message: '(#100) Tried accessing nonexisting field (unsupported_field) on node type Page',
          type: 'OAuthException',
          code: 100,
        }
      }
    };
    throw err;
  });
  await assert.rejects(
    SocialAccounts.connect('instagram','code','https://tenderhub.lk/api/admin/social-oauth/instagram/callback','7'),
    (err) => {
      assert.match(err.message, /Facebook Graph API request failed \\(code 100\\)/);
      return true;
    }
  );
  const diag = await SocialAccounts.instagramDiagnostic();
  assert.equal(diag.outcome, 'failed');
  assert.equal(diag.verification_status, 'failed');
  assert.equal(diag.meta_error.code, 100);
  assert.match(diag.meta_error.message, /Tried accessing nonexisting field/);
`));

test('preview shows the real draft per platform, and generates one only when asked', () => isolated(`
  await seedTender(60);
  let p=await SocialAutomation.preview('60',false);
  assert.equal(p.available,false);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM marketing_posts')).n,0,'a read never creates a draft');
  p=await SocialAutomation.preview('60',true);
  assert.equal(p.available,true);assert.match(p.poster_url,/^\\/storage\\/posters\\/poster_/);
  // Same caption everywhere, cut only at each platform's limit.
  assert.equal(p.platforms.instagram.text,p.platforms.facebook.text.slice(0,2200));
  assert.equal(p.platforms.tiktok.text,p.platforms.facebook.text.slice(0,4000));
  assert.ok(p.platforms.tiktok.title.length<=90);
  assert.match(p.platforms.facebook.text,/#TenderHub/);
  assert.match(p.platforms.facebook.text,/#Colombo\\b/,'generated description includes the tender location hashtag');
  const originalPoster=p.poster_url;
  const originalText=p.platforms.facebook.text;
  const originalVersion=p.version_number;
  p=await SocialAutomation.preview('60',true);
  assert.notEqual(p.poster_url,originalPoster,'regenerate must replace the artwork even on the current template');
  assert.equal(p.platforms.facebook.text,originalText,'artwork regeneration preserves the caption');
  assert.equal(p.version_number,originalVersion,'artwork regeneration preserves the active version');
  assert.equal((await SocialAutomation.preview('60',false)).poster_url,p.poster_url);
  assert.equal((await queryOne("SELECT COUNT(*) AS n FROM social_post_targets WHERE automation_enabled=1")).n,0,'preview never enables automation');
  route('get','/notices/61',async()=>{throw httpError(404,{});});
  await assert.rejects(SocialAutomation.preview('61',true),/not publicly published/);
`));

test('protected Facebook and Instagram connections self-heal publishing and cannot be disabled or removed', () => isolated(`
  for (const platform of ['facebook','instagram']) {
    await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher,settings_json) VALUES (?,?,?,?,?)",
      [platform,platform==='facebook'?'1001':'1784','connected',seal(platform+'-token'),JSON.stringify({publishing_enabled:false,account_type:'BUSINESS'})]);
    assert.equal(await SocialAccounts.publishingEnabled(platform),true);
    assert.equal(JSON.parse((await SocialAccounts.row(platform)).settings_json).publishing_enabled,true);
    await assert.rejects(SocialAccounts.setSettings(platform,{publishing_enabled:false},'staff#7'),/always enabled/);
    await assert.rejects(SocialAccounts.disconnect(platform,'staff#7'),/protected TenderHub production connection/);
    assert.ok(await SocialAccounts.row(platform),'protected connection row must remain stored');
  }
`));

test('paused Instagram refuses immediate posts instead of showing a post that never publishes', () => isolated(`
  await seedTender(901); connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  await SocialAccounts.pauseInstagramActivity('Instagram: We restrict certain activity to protect our community. (code 4/2207051)');
  await assert.rejects(SocialAutomation.decide('901',{action:'enable',platforms:{instagram:{enabled:true,mode:'now'}}},'7'),/paused because Meta restricted/);
  await SocialAutomation.decide('901',{action:'enable',platforms:{facebook:{enabled:true,mode:'hold'},instagram:{enabled:true,mode:'hold'}}},'7');
  const ig=await target(901,'instagram');
  await execute("UPDATE social_post_targets SET status='failed' WHERE id=?",[ig.id]);
  await assert.rejects(SocialAutomation.act(ig.id,'retry',{},'7'),/paused because Meta restricted/);
  assert.equal((await target(901,'instagram')).status,'failed','refused retry leaves the row unchanged');
  route('post','/1001/photos',async()=>({data:{id:'photo-901',post_id:'1001_901'}}));
  route('get','/1001_901',async()=>({data:{permalink_url:'https://www.facebook.com/tenderhub/posts/901'}}));
  await SocialAutomation.act((await target(901,'facebook')).id,'publish-now',{},'7');
  await SocialAutomation.runDue();
  assert.equal((await target(901,'facebook')).status,'published','Facebook is unaffected by the Instagram pause');
`));

test('a paused Instagram queue closes past days and resume paces the rest on the 20-minute cadence', () => isolated(`
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  for (const id of [911,912,913,914]) {
    await seedTender(id);
    await SocialAutomation.decide(String(id),{action:'enable',platforms:{instagram:{enabled:true,mode:'schedule',scheduled_at:new Date(Date.now()+3600000).toISOString()}}},'7');
  }
  await execute("UPDATE social_post_targets SET scheduled_at=?, collection_day=?",[sqlTime(new Date(Date.now()-3600000)),today]);
  await execute("UPDATE social_post_targets SET collection_day='2026-01-01' WHERE source_id='911'");
  await SocialAccounts.pauseInstagramActivity('Instagram: We restrict certain activity to protect our community. (code 4/2207051)');
  const paused=await SocialAutomation.runDue();
  assert.equal(paused.claimed,0);
  const old=await target(911,'instagram');
  assert.equal(old.status,'cancelled');assert.match(old.last_error,/not reposted on a later day/);
  assert.equal((await target(912,'instagram')).status,'scheduled','today stays queued while paused');

  const result=await SocialAutomation.resumeInstagram('7');
  assert.equal(result.queued,3);
  const slots=(await queryAll("SELECT scheduled_at FROM social_post_targets WHERE platform='instagram' AND status='scheduled' ORDER BY scheduled_at")).map(r=>Date.parse(r.scheduled_at.replace(' ','T')+'Z'));
  assert.equal(slots.length,3);
  assert.ok(slots[0]<=Date.now(),'first post is due immediately');
  assert.equal(slots[1]-slots[0],20*60000);assert.equal(slots[2]-slots[1],20*60000);
  assert.equal(await SocialAccounts.providerPause('instagram'),null);

  route('post','/1784/media',async()=>({data:{id:'container-x'}}));
  route('get','/container-x',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>({data:{id:'ig-x'}}));
  route('get','/ig-x',async()=>({data:{permalink:'https://www.instagram.com/p/ig-x/'}}));
  const first=await SocialAutomation.runDue();
  assert.equal(first.published,1,'only the first paced post is released');
  assert.equal((await SocialAutomation.runDue()).claimed,0);
`));

test('an overdue Instagram backlog publishes one post per pass without delaying Facebook', () => isolated(`
  connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  const at=new Date(Date.now()+3600000).toISOString();
  for (const id of [921,922,923]) {
    await seedTender(id);
    await SocialAutomation.decide(String(id),{action:'enable',platforms:{facebook:{enabled:true,mode:'schedule',scheduled_at:at},instagram:{enabled:true,mode:'schedule',scheduled_at:at}}},'7');
  }
  await execute("UPDATE social_post_targets SET scheduled_at=?",[sqlTime(new Date(Date.now()-3600000))]);
  route('post','/1001/photos',async(url,body)=>({data:{id:'photo',post_id:'1001_'+Math.random().toString(36).slice(2)}}));
  route('get','/1001_',async()=>({data:{permalink_url:'https://www.facebook.com/tenderhub'}}));
  route('post','/1784/media',async()=>({data:{id:'container-b'}}));
  route('get','/container-b',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>({data:{id:'ig-b'}}));
  route('get','/ig-b',async()=>({data:{permalink:'https://www.instagram.com/p/ig-b/'}}));
  const report=await SocialAutomation.runDue();
  const rows=await queryAll("SELECT platform,status FROM social_post_targets");
  assert.equal(rows.filter(r=>r.platform==='facebook'&&r.status==='published').length,3,'every due Facebook post publishes');
  assert.equal(rows.filter(r=>r.platform==='instagram'&&r.status==='published').length,1,'Instagram is throttled to one per pass');
  assert.equal(report.published,4);
  await SocialAutomation.runDue();
  assert.equal((await queryAll("SELECT id FROM social_post_targets WHERE platform='instagram' AND status='published'")).length,2);
`));

test('connection health runs in the engine and reports a provider pause as degraded, not ok', () => isolated(`
  const {SocialHealth}=require('./dist/services/social/health.js');
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  route('get',/./,async()=>({data:{id:'1784',user_id:'1784',username:'tenderhub.lk',name:'TenderHub',account_type:'BUSINESS'}}));
  const healthy=await SocialHealth.check();
  assert.deepEqual(healthy.connections,{instagram:{ok:true,state:'ok'}});
  assert.equal(healthy.failed,false);assert.equal(healthy.degraded,false);

  await SocialAccounts.pauseInstagramActivity('Instagram: We restrict certain activity to protect our community. (code 4/2207051)');
  const res=response();
  await SocialController.health({},res);
  const {connections,failed,degraded}=res.body.data;
  assert.equal(connections.instagram.state,'degraded');
  assert.equal(connections.instagram.ok,false);
  assert.equal(connections.instagram.paused_by_provider,true);
  assert.match(connections.instagram.error,/paused by provider.*2207051/);
  assert.equal(degraded,true);assert.equal(failed,false,'a valid credential under a provider pause is not a failed connection');
  assert.ok(await SocialAccounts.providerPause('instagram'),'the health check never lifts the pause');
`));

test('split workers: an Instagram pass never claims Facebook and a Facebook pass never claims Instagram', () => isolated(`
  await seedTender(831);connectFacebookEnv();
  await execute("INSERT INTO social_accounts (platform,account_id,status,token_cipher) VALUES ('instagram','1784','connected',?)",[seal('ig-token')]);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Colombo'}).format(new Date());
  await SocialAutomation.bulkEnableAll(['facebook','instagram'],['831'],today,'7');
  await execute("UPDATE social_post_targets SET scheduled_at=?",[sqlTime(new Date(Date.now()-1000))]);
  route('post','/photos',async()=>({data:{id:'photo',post_id:'fb-831'}}));
  route('post','/1784/media',async()=>({data:{id:'container'}}));
  route('get','/container',async()=>({data:{status_code:'FINISHED'}}));
  route('post','/1784/media_publish',async()=>({data:{id:'ig-831'}}));

  let report=await SocialAutomation.runDue({platform:'instagram'});
  assert.equal(report.claimed,1);
  assert.equal((await target(831,'instagram')).status,'published');
  assert.equal((await target(831,'facebook')).status,'scheduled','the Instagram worker leaves the Facebook sibling alone');
  assert.equal(calls.filter(c=>c.url.includes('/photos')).length,0);

  report=await SocialAutomation.runDue({platform:'facebook'});
  assert.equal(report.claimed,1);
  assert.equal((await target(831,'facebook')).external_post_id,'fb-831');
  assert.equal(calls.filter(c=>c.url.endsWith('/1784/media_publish')).length,1,'Instagram is never published twice');
`));
